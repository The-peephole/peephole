import { describe, expect, it, vi } from "vitest"

import { PreviewWorkerLoop } from "../services/preview-worker/workerLoop"
import type { PreviewJobRunOptions } from "../services/preview-worker/worker"
import type {
  PreviewQueueConsumer,
  PreviewQueueLease,
} from "../services/preview-api/ports"
import {
  composeWorkerObservability,
  createDropOnBackpressureWriter,
} from "../services/production/workerObservability"
import type { BuildPlan, QueuedPreviewJob } from "../types/preview"

const repository = {
  repositoryId: 1,
  owner: "acme",
  name: "web",
  commitSha: "0123456789abcdef0123456789abcdef01234567",
}

const plan: BuildPlan = {
  contractVersion: "static-v1",
  repository,
  sourceRoot: ".",
  packageManager: "none",
  installCommand: null,
  buildCommand: null,
  outputDirectory: ".",
}

const job: QueuedPreviewJob = {
  jobId: "job-1",
  repository,
  plan,
  cacheKey: "cache-1",
}

class FakeQueue implements PreviewQueueConsumer {
  calls: string[] = []
  constructor(private lease_: PreviewQueueLease | null) {}
  renew = vi.fn(async () => true)
  acknowledge = vi.fn(async () => {
    this.calls.push("acknowledge")
    return true
  })
  release = vi.fn(async () => {
    this.calls.push("release")
    return true
  })
  async lease() {
    this.calls.push("lease")
    const next = this.lease_
    this.lease_ = null
    return next
  }
}

async function runOnce(
  lease: PreviewQueueLease,
  run: (job: QueuedPreviewJob, options?: PreviewJobRunOptions) => Promise<void>,
  log?: (event: never) => void,
  queue = new FakeQueue(lease),
) {
  const loop = new PreviewWorkerLoop(
    queue,
    { run },
    {
      workerId: "worker-1",
      now: () => new Date("2026-12-30T00:00:00.000Z"),
      ...(log ? { log: log as never } : {}),
    },
  )
  const result = await loop.runOnce()
  return { queue, result }
}

describe("queueWaitMs from the lease to the worker", () => {
  it("passes a valid wait, including zero and fractions", async () => {
    for (const wait of [0, 0.5, 1234, 3_600_000]) {
      const seen: Array<PreviewJobRunOptions | undefined> = []
      await runOnce({ job, attempts: 1, queueWaitMs: wait }, async (_j, o) => {
        seen.push(o)
      })
      expect(seen[0]?.queueWaitMs).toBe(wait)
    }
  })

  it("passes the wait of a retry and of a recovered lease as given", async () => {
    const seen: Array<PreviewJobRunOptions | undefined> = []
    await runOnce({ job, attempts: 2, queueWaitMs: 40 }, async (_j, o) => {
      seen.push(o)
    })
    expect(seen[0]).toMatchObject({ queueWaitMs: 40, recovered: true })
  })

  it("leaves the wait out when the queue does not know it (never a guessed 0)", async () => {
    const seen: Array<PreviewJobRunOptions | undefined> = []
    const { queue } = await runOnce({ job, attempts: 1 }, async (_j, o) => {
      seen.push(o)
    })
    expect(seen[0] && "queueWaitMs" in seen[0]).toBe(false)
    expect(queue.calls).toEqual(["lease", "acknowledge"])
  })

  it("treats an invalid wait as unknown and still runs and acknowledges the job", async () => {
    for (const bad of [Number.NaN, Infinity, -Infinity, -1, "12", null, {}]) {
      const seen: Array<PreviewJobRunOptions | undefined> = []
      const { queue, result } = await runOnce(
        { job, attempts: 1, queueWaitMs: bad as unknown as number },
        async (_j, o) => {
          seen.push(o)
        },
      )
      expect(result).toBe(true)
      expect(seen[0] && "queueWaitMs" in seen[0]).toBe(false)
      expect(queue.calls).toEqual(["lease", "acknowledge"])
    }
  })
})

describe("production observability composition", () => {
  const event = {
    schema: "peephole.worker-log.v1",
    event: "job_completed",
    correlationId: "job-1",
    durationMs: 12,
  } as const

  it("writes one JSON line per event and feeds the metrics", () => {
    const lines: string[] = []
    const obs = composeWorkerObservability({ write: (l) => lines.push(l) })
    obs.sink(event)
    expect(lines).toHaveLength(1)
    expect(JSON.parse(lines[0] as string)).toEqual(event)
    expect(obs.metrics.snapshot().counters.jobs_total.ok).toBe(1)
  })

  it("never throws or rejects when the writer fails, and still counts", async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on("unhandledRejection", onUnhandled)
    try {
      const throwing = composeWorkerObservability({
        write: () => {
          throw new Error("disk full")
        },
      })
      const rejecting = composeWorkerObservability({
        write: () => Promise.reject(new Error("pipe closed")),
      })
      for (const obs of [throwing, rejecting]) {
        expect(() => obs.sink(event)).not.toThrow()
        expect(() => obs.logSnapshot()).not.toThrow()
        expect(obs.metrics.snapshot().counters.jobs_total.ok).toBe(1)
      }
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(unhandled).toEqual([])
    } finally {
      process.off("unhandledRejection", onUnhandled)
    }
  })

  it("survives hostile events without writing or counting them", () => {
    const lines: string[] = []
    const obs = composeWorkerObservability({ write: (l) => lines.push(l) })
    const hostile = {
      schema: "peephole.worker-log.v1",
      get event(): string {
        throw new Error("boom")
      },
    }
    for (const input of [hostile, null, undefined, 1, "x"]) {
      expect(() => obs.sink(input as never)).not.toThrow()
    }
    expect(obs.metrics.snapshot().counters.jobs_started_total).toBe(0)
    expect(lines).toEqual([])
  })

  it("writes only events with the worker-log schema", () => {
    const lines: string[] = []
    const obs = composeWorkerObservability({ write: (l) => lines.push(l) })
    obs.sink({ schema: "other", event: "job_completed" } as never)
    obs.sink({ event: "job_completed", token: "ghp_secret" } as never)
    expect(lines).toEqual([])
    obs.sink(event)
    expect(lines).toHaveLength(1)
  })

  it("the default writer drops lines under back-pressure instead of waiting", () => {
    const written: string[] = []
    const stream = {
      writableNeedDrain: false,
      write: (chunk: string) => {
        written.push(chunk)
        return true
      },
    }
    const writer = createDropOnBackpressureWriter(stream)
    writer("a")
    stream.writableNeedDrain = true
    writer("b")
    writer("c")
    stream.writableNeedDrain = false
    writer("d")
    expect(written).toEqual(["a\n", "d\n"])
    expect(writer.dropped()).toBe(2)
  })

  it("writes the metrics snapshot as one line without ids", () => {
    const lines: string[] = []
    const obs = composeWorkerObservability({ write: (l) => lines.push(l) })
    obs.sink(event)
    obs.logSnapshot()
    expect(lines).toHaveLength(2)
    const snapshot = JSON.parse(lines[1] as string)
    expect(snapshot.schema).toBe("peephole.worker-metrics.v1")
    expect(lines[1]).not.toContain("job-1")
  })

  it("does not change loop behavior when the sink or writer fails", async () => {
    const run = vi.fn(async () => undefined)
    const failing = composeWorkerObservability({
      write: () => {
        throw new Error("disk full")
      },
    })
    const healthy = await runOnce({ job, attempts: 1, queueWaitMs: 5 }, run)
    const broken = await runOnce(
      { job, attempts: 1, queueWaitMs: 5 },
      run,
      failing.sink as never,
    )
    expect(broken.result).toBe(healthy.result)
    expect(broken.queue.calls).toEqual(healthy.queue.calls)

    // a failing job is released exactly as without observability
    const failRun = async () => {
      throw new Error("worker crashed")
    }
    const plainQueue = new FakeQueue({ job, attempts: 1 })
    const loudQueue = new FakeQueue({ job, attempts: 1 })
    await expect(
      runOnce({ job, attempts: 1 }, failRun, undefined, plainQueue),
    ).rejects.toThrow("worker crashed")
    await expect(
      runOnce({ job, attempts: 1 }, failRun, failing.sink as never, loudQueue),
    ).rejects.toThrow("worker crashed")
    expect(plainQueue.calls).toEqual(["lease", "release"])
    expect(loudQueue.calls).toEqual(plainQueue.calls)
  })
})
