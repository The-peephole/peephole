import { describe, expect, it, vi } from "vitest"

import { BackendRuntimeWorkerLoop } from "../services/backend-runtime-worker/backendRuntimeWorkerLoop"
import { FullStackPreviewWorkerLoop } from "../services/fullstack-preview-worker/fullStackPreviewWorkerLoop"
import { PreviewWorkerLoop } from "../services/preview-worker/workerLoop"
import {
  WorkerLoopActivityTracker,
  notifyActivity,
  type WorkerLoopActivity,
} from "../services/shared/workerActivity"

function clock(start = 1_000) {
  let value = start
  return { now: () => value, advance: (ms: number) => (value += ms) }
}

describe("WorkerLoopActivityTracker", () => {
  it("is healthy right after creation and while polling regularly", () => {
    const c = clock()
    const t = new WorkerLoopActivityTracker(c.now)
    expect(t.state).toBe("starting")
    expect(t.healthy()).toBe(true)
    t.started()
    for (let i = 0; i < 20; i += 1) {
      t.polling(1_000)
      c.advance(1_000)
      expect(t.healthy()).toBe(true)
    }
    expect(t.state).toBe("idle")
  })

  it("reports an idle loop that stopped polling as unhealthy after 3 intervals + 5 s", () => {
    const c = clock()
    const t = new WorkerLoopActivityTracker(c.now)
    t.polling(1_000)
    c.advance(8_000)
    expect(t.healthy()).toBe(true)
    c.advance(1)
    expect(t.healthy()).toBe(false)
    t.polling(1_000)
    expect(t.healthy()).toBe(true)
  })

  it("keeps a busy worker healthy for hours as long as lease renewals arrive", () => {
    const c = clock()
    const t = new WorkerLoopActivityTracker(c.now)
    t.polling(1_000)
    t.leaseStarted(210_000)
    expect(t.state).toBe("busy")
    // a 3 hour job: renewals every leaseMs/3 = 70 s, no polling at all
    for (let elapsed = 0; elapsed < 3 * 3_600_000; elapsed += 70_000) {
      c.advance(70_000)
      expect(t.healthy()).toBe(true)
      t.leaseRenewed()
    }
    t.leaseFinished()
    expect(t.state).toBe("idle")
    expect(t.healthy()).toBe(true)
  })

  it("flags a busy worker whose renewals stopped, after one lease period", () => {
    const c = clock()
    const t = new WorkerLoopActivityTracker(c.now)
    t.leaseStarted(210_000)
    c.advance(210_000)
    expect(t.healthy()).toBe(true)
    c.advance(1)
    expect(t.healthy()).toBe(false)
    t.leaseRenewed()
    expect(t.healthy()).toBe(true)
  })

  it("treats draining as healthy and never lets a late poll or lease undo it", () => {
    const c = clock()
    const t = new WorkerLoopActivityTracker(c.now)
    t.leaseStarted(210_000)
    t.draining()
    expect(t.state).toBe("draining")
    c.advance(10 * 60_000)
    expect(t.healthy()).toBe(true)
    t.polling(1_000)
    t.leaseStarted(1)
    expect(t.state).toBe("draining")
  })

  it("accepts a stop after draining and flags an unexpected stop", () => {
    const orderly = new WorkerLoopActivityTracker(clock().now)
    orderly.draining()
    orderly.stopped()
    expect(orderly.state).toBe("stopped")
    expect(orderly.healthy()).toBe(true)

    const crashed = new WorkerLoopActivityTracker(clock().now)
    crashed.polling(1_000)
    crashed.stopped()
    expect(crashed.healthy()).toBe(false)
    crashed.draining()
    expect(crashed.state).toBe("stopped")
    expect(crashed.healthy()).toBe(false)
  })

  it("ignores nonsense durations instead of corrupting its thresholds", () => {
    const c = clock()
    const t = new WorkerLoopActivityTracker(c.now)
    t.polling(Number.NaN)
    t.polling(-5)
    t.leaseStarted(Number.POSITIVE_INFINITY)
    t.leaseStarted(0)
    c.advance(5 * 3_600_000)
    expect(t.healthy()).toBe(true) // busy with an unknown lease length is never declared stale
  })

  it("notifyActivity swallows an observer that throws", () => {
    expect(() =>
      notifyActivity(() => {
        throw new Error("observer down")
      }),
    ).not.toThrow()
  })
})

type Family = {
  name: string
  lease: unknown
  create: (
    queue: unknown,
    run: () => Promise<void>,
    activity: WorkerLoopActivity | undefined,
    extra?: Record<string, unknown>,
  ) => {
    runOnce(signal?: AbortSignal): Promise<boolean>
    runUntilStopped(signal: AbortSignal): Promise<void>
  }
}

const families: Family[] = [
  {
    name: "static",
    lease: { job: { jobId: "job-1" }, attempts: 1 },
    create: (queue, run, activity, extra) =>
      new PreviewWorkerLoop(
        queue as never,
        { run },
        {
          workerId: "w-1",
          leaseMs: 3_000,
          activity,
          ...extra,
        },
      ),
  },
  {
    name: "backend",
    lease: { job: { runtimeId: "runtime-1" }, attempts: 1 },
    create: (queue, run, activity, extra) =>
      new BackendRuntimeWorkerLoop(
        queue as never,
        { run },
        {
          workerId: "w-1",
          leaseMs: 3_000,
          activity,
          ...extra,
        },
      ),
  },
  {
    name: "fullstack",
    lease: { preview: { previewId: "preview-1" }, attempts: 1 },
    create: (queue, run, activity, extra) =>
      new FullStackPreviewWorkerLoop(
        queue as never,
        { run },
        {
          workerId: "w-1",
          leaseMs: 3_000,
          activity,
          ...extra,
        },
      ),
  },
]

function fakeQueue(lease: unknown) {
  const pending = [lease]
  const calls: string[] = []
  return {
    calls,
    lease: vi.fn(async () => {
      calls.push("lease")
      return pending.shift() ?? null
    }),
    renew: vi.fn(async () => true),
    acknowledge: vi.fn(async () => {
      calls.push("acknowledge")
      return true
    }),
    release: vi.fn(async () => {
      calls.push("release")
      return true
    }),
  }
}

function recorder() {
  const events: string[] = []
  const activity: WorkerLoopActivity = {
    started: () => void events.push("started"),
    polling: (ms) => void events.push(`polling:${String(ms)}`),
    leaseStarted: (ms) => void events.push(`leaseStarted:${String(ms)}`),
    leaseRenewed: () => void events.push("leaseRenewed"),
    leaseFinished: () => void events.push("leaseFinished"),
    draining: () => void events.push("draining"),
    stopped: () => void events.push("stopped"),
  }
  return { events, activity }
}

describe.each(families)("$name worker loop activity hooks", (family) => {
  it("reports polling, lease start, renewals and the end of the lease", async () => {
    vi.useFakeTimers()
    try {
      const { events, activity } = recorder()
      const queue = fakeQueue(family.lease)
      let finish!: () => void
      const gate = new Promise<void>((resolve) => (finish = resolve))
      const loop = family.create(queue, () => gate, activity)
      const running = loop.runOnce()
      await vi.advanceTimersByTimeAsync(0)
      expect(events.slice(0, 2)).toEqual(["polling:1000", "leaseStarted:3000"])
      await vi.advanceTimersByTimeAsync(1_000) // leaseMs / 3
      expect(events).toContain("leaseRenewed")
      finish()
      await expect(running).resolves.toBe(true)
      expect(events.at(-1)).toBe("leaseFinished")
    } finally {
      vi.useRealTimers()
    }
  })

  it("reports an empty poll without a lease", async () => {
    const { events, activity } = recorder()
    const loop = family.create(fakeQueue(null), async () => undefined, activity)
    await expect(loop.runOnce()).resolves.toBe(false)
    expect(events).toEqual(["polling:1000"])
  })

  it("does not change what the loop does when the observer throws", async () => {
    const boom = () => {
      throw new Error("observer down")
    }
    const broken: WorkerLoopActivity = {
      started: boom,
      polling: boom,
      leaseStarted: boom,
      leaseRenewed: boom,
      leaseFinished: boom,
      draining: boom,
      stopped: boom,
    }
    const okQueue = fakeQueue(family.lease)
    const ok = family.create(okQueue, async () => undefined, broken)
    await expect(ok.runOnce()).resolves.toBe(true)
    expect(okQueue.calls).toEqual(["lease", "acknowledge"])

    const failQueue = fakeQueue(family.lease)
    const failing = family.create(
      failQueue,
      async () => {
        throw new Error("job crashed")
      },
      broken,
    )
    await expect(failing.runOnce()).rejects.toThrow("job crashed")
    expect(failQueue.calls).toEqual(["lease", "release"])
  })

  it("reports draining when shutdown is requested and stopped when the loop returns", async () => {
    const { events, activity } = recorder()
    const loop = family.create(
      fakeQueue(null),
      async () => undefined,
      activity,
      {
        wait: (_ms: number, signal: AbortSignal) =>
          new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          ),
      },
    )
    const controller = new AbortController()
    const done = loop.runUntilStopped(controller.signal)
    await new Promise((resolve) => setTimeout(resolve, 5))
    controller.abort()
    await done
    expect(events[0]).toBe("started")
    expect(events).toContain("polling:1000")
    expect(events.indexOf("draining")).toBeGreaterThan(0)
    expect(events.at(-1)).toBe("stopped")
    expect(events.indexOf("draining")).toBeLessThan(events.indexOf("stopped"))
  })

  it("works without any observer", async () => {
    const queue = fakeQueue(family.lease)
    const loop = family.create(queue, async () => undefined, undefined)
    await expect(loop.runOnce()).resolves.toBe(true)
    expect(queue.calls).toEqual(["lease", "acknowledge"])
  })
})
