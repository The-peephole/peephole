import { describe, expect, it, vi } from "vitest"

import { PreviewWorkerLoop } from "../services/preview-worker/workerLoop"
import type { PreviewWorkerLoopOptions } from "../services/preview-worker/workerLoop"
import type { WorkerLogEvent } from "../services/preview-worker/workerLog"
import { createWorkerJobLogger } from "../services/preview-worker/workerLog"
import type {
  PreviewQueueConsumer,
  PreviewQueueLease,
} from "../services/preview-api/ports"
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

const queuedJob: QueuedPreviewJob = {
  jobId: "job-1",
  repository,
  plan,
  cacheKey: "cache-1",
}

const ALLOWED = new Set([
  "schema",
  "event",
  "correlationId",
  "attempt",
  "recovered",
  "abandon",
  "renewOutcome",
  "leaseOutcome",
  "durationMs",
  "durationKnown",
])

class FakeQueue implements PreviewQueueConsumer {
  leases: Array<PreviewQueueLease | null> = []
  calls: string[] = []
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
    return this.leases.shift() ?? null
  }
}

function setup(
  attempts: number,
  options: Partial<PreviewWorkerLoopOptions> = {},
) {
  const queue = new FakeQueue()
  queue.leases.push({ job: queuedJob, attempts })
  const events: WorkerLogEvent[] = []
  let tick = 0
  const loop = (
    run: (...args: unknown[]) => Promise<void>,
    extra: Partial<PreviewWorkerLoopOptions> = {},
  ) =>
    new PreviewWorkerLoop(
      queue,
      { run },
      {
        workerId: "worker-secret-1",
        now: () => new Date("2026-09-02T00:00:00.000Z"),
        log: (event) => events.push(event),
        monotonicNow: () => (tick += 10),
        ...options,
        ...extra,
      },
    )
  return { queue, events, loop }
}

describe("PreviewWorkerLoop lease logging", () => {
  it("logs acquired and acknowledged on success", async () => {
    const { queue, events, loop } = setup(1)
    await expect(loop(async () => undefined).runOnce()).resolves.toBe(true)
    expect(events.map((e) => e.event)).toEqual([
      "lease_acquired",
      "lease_finished",
    ])
    expect(events[0]).toMatchObject({
      correlationId: "job-1",
      attempt: 1,
      recovered: false,
      abandon: false,
    })
    expect(events[1]).toMatchObject({
      leaseOutcome: "acknowledged",
      attempt: 1,
      durationMs: 10,
    })
    expect(queue.calls).toEqual(["lease", "acknowledge"])
  })

  it("logs recovered and abandon flags", async () => {
    const { events, loop } = setup(4)
    const run = vi.fn(async () => undefined)
    await loop(run, { maxAttempts: 3 }).runOnce()
    expect(events[0]).toMatchObject({
      attempt: 4,
      recovered: true,
      abandon: true,
    })
    expect(run).toHaveBeenCalledWith(
      queuedJob,
      expect.objectContaining({ recovered: true, abandon: true }),
    )
  })

  it("logs acknowledge_lost", async () => {
    const { queue, events, loop } = setup(1)
    queue.acknowledge.mockResolvedValue(false)
    await loop(async () => undefined).runOnce()
    expect(events[1]?.leaseOutcome).toBe("acknowledge_lost")
  })

  it("logs released on the failure path and rethrows", async () => {
    const { events, loop } = setup(2)
    const failure = new Error("boom")
    await expect(
      loop(async () => Promise.reject(failure)).runOnce(),
    ).rejects.toBe(failure)
    expect(events.map((e) => e.event)).toEqual([
      "lease_acquired",
      "lease_finished",
    ])
    expect(events[1]).toMatchObject({ leaseOutcome: "released", attempt: 2 })
  })

  it("logs release_lost", async () => {
    const { queue, events, loop } = setup(1)
    queue.release.mockResolvedValue(false)
    await expect(
      loop(async () => Promise.reject(new Error("x"))).runOnce(),
    ).rejects.toThrow("x")
    expect(events[1]?.leaseOutcome).toBe("release_lost")
  })

  it("logs release_failed and still reports the rejection", async () => {
    const onError = vi.fn()
    const { queue, events, loop } = setup(1, { onError })
    const releaseError = new Error("db down")
    const failure = new Error("x")
    queue.release.mockRejectedValue(releaseError)
    await expect(
      loop(async () => Promise.reject(failure)).runOnce(),
    ).rejects.toBe(failure)
    expect(events[1]?.leaseOutcome).toBe("release_failed")
    expect(onError).toHaveBeenCalledWith(releaseError)
    expect(events.filter((e) => e.event === "lease_finished")).toHaveLength(1)
  })

  it("logs renewal ok, lost and error", async () => {
    vi.useFakeTimers()
    try {
      const onError = vi.fn()
      const { queue, events, loop } = setup(1, { onError, leaseMs: 3_000 })
      const renewError = new Error("renew failed")
      queue.renew
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false)
        .mockRejectedValueOnce(renewError)
      let release: () => void = () => undefined
      const run = (...args: unknown[]) => {
        const options = args[1] as { signal: AbortSignal }
        return new Promise<void>((resolve) => {
          release = resolve
          options.signal.addEventListener("abort", () => undefined)
        })
      }
      const pending = loop(run).runOnce()
      await vi.advanceTimersByTimeAsync(1_000)
      await vi.advanceTimersByTimeAsync(1_000)
      release()
      await pending
      const renewed = events.filter((e) => e.event === "lease_renewed")
      expect(renewed.map((e) => e.renewOutcome)).toEqual(["ok", "lost"])
      expect(renewed[0]?.attempt).toBe(1)

      const second = setup(1, { onError, leaseMs: 3_000 })
      second.queue.renew.mockRejectedValue(renewError)
      const pendingTwo = second.loop(run).runOnce()
      await vi.advanceTimersByTimeAsync(1_000)
      release()
      await pendingTwo
      expect(
        second.events
          .filter((e) => e.event === "lease_renewed")
          .map((e) => e.renewOutcome),
      ).toEqual(["error"])
      expect(onError).toHaveBeenCalledWith(renewError)
    } finally {
      vi.useRealTimers()
    }
  })

  it("emits nothing without a lease", async () => {
    const { queue, events, loop } = setup(1)
    queue.leases.length = 0
    await expect(loop(async () => undefined).runOnce()).resolves.toBe(false)
    expect(events).toEqual([])
    expect(queue.calls).toEqual(["lease"])
  })

  it("behaves the same without a log option", async () => {
    const queue = new FakeQueue()
    queue.leases.push({ job: queuedJob, attempts: 1 })
    const loop = new PreviewWorkerLoop(
      queue,
      { run: async () => undefined },
      { workerId: "worker-1" },
    )
    await expect(loop.runOnce()).resolves.toBe(true)
    expect(queue.calls).toEqual(["lease", "acknowledge"])
  })

  it("is unaffected by throwing or rejecting sinks and a throwing clock", async () => {
    for (const log of [
      () => {
        throw new Error("sink")
      },
      () => Promise.reject(new Error("sink")) as unknown as void,
    ]) {
      const { queue, loop } = setup(1)
      await expect(
        loop(async () => undefined, { log }).runOnce(),
      ).resolves.toBe(true)
      expect(queue.calls).toEqual(["lease", "acknowledge"])
    }
    const { queue, events, loop } = setup(1)
    await expect(
      loop(async () => undefined, {
        monotonicNow: () => {
          throw new Error("clock")
        },
      }).runOnce(),
    ).resolves.toBe(true)
    expect(queue.calls).toEqual(["lease", "acknowledge"])
    expect(events[1]?.durationMs).toBe(0)
  })

  it("uses the last finite clock value when the clock misbehaves", () => {
    const values: Array<number | "throw"> = [100, "throw", Number.NaN, 150]
    const logger = createWorkerJobLogger("job-1", {
      now: () => {
        const value = values.shift()
        if (value === "throw" || value === undefined) throw new Error("c")
        return value
      },
    })
    expect(logger.now()).toBe(100)
    expect(logger.now()).toBe(100)
    expect(logger.now()).toBe(100)
    expect(logger.now()).toBe(150)
    expect(logger.leaseFinished("acknowledged", 100, 1).durationMs).toBe(50)
  })

  it("omits invalid attempts and carries only allowlisted fields", async () => {
    const logger = createWorkerJobLogger("job-1")
    expect(logger.leaseRenewed("ok", 0)).not.toHaveProperty("attempt")
    expect(logger.leaseAcquired(1.5, false, false)).not.toHaveProperty(
      "attempt",
    )
    const { events, loop } = setup(2)
    await expect(
      loop(async () => Promise.reject(new Error("secret-detail"))).runOnce(),
    ).rejects.toThrow()
    for (const event of events) {
      expect(Object.keys(event).every((key) => ALLOWED.has(key))).toBe(true)
      const text = JSON.stringify(event)
      expect(text).not.toContain("worker-secret-1")
      expect(text).not.toContain("acme")
      expect(text).not.toContain("secret-detail")
    }
  })
})
