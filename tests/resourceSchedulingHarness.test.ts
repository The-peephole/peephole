import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ResourceSchedulingHarness } from "./support/resourceSchedulingHarness"
import type { AdmissionClock } from "../services/preview-worker/resourceAdmission"

const clock: AdmissionClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) =>
    clearTimeout(handle as ReturnType<typeof setTimeout>),
}
beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(0)
})
afterEach(() => vi.useRealTimers())

describe("controlled resource comparison harness (synthetic)", () => {
  it.each([false, true])(
    "runs two jobs in parallel with ample capacity (gate %s)",
    async (enabled) => {
      const h = new ResourceSchedulingHarness(enabled, clock, 3, 1)
      const a = h.start()
      const b = h.start()
      await Promise.all([a.started, b.started])
      expect(h.peakActive).toBe(2)
      await vi.advanceTimersByTimeAsync(20)
      a.finish()
      b.finish()
      const reports = await Promise.all([a.done, b.done])
      expect(reports.map((r) => r.outcome)).toEqual(["ready", "ready"])
      expect(
        reports.every((r) => r.attempts === 1 && r.queueWaitMs === null),
      ).toBe(true)
      expect(h.resources).toEqual({ active: 0, diskUsed: 0 })
      expect(h.summary()).toMatchObject({
        ready: 2,
        total: 2,
        successRate: 1,
        syntheticThroughputPerSecond: 100,
        peakActive: 2,
        queueWaitMs: null,
      })
    },
  )
  it("waits for synthetic disk reserve headroom and resumes after release", async () => {
    const h = new ResourceSchedulingHarness(true, clock, 2, 1)
    const a = h.start()
    await a.started
    const b = h.start()
    await vi.advanceTimersByTimeAsync(20)
    expect(h.peakActive).toBe(1)
    a.finish()
    expect((await a.done).outcome).toBe("ready")
    await b.started
    b.finish()
    const report = await b.done
    expect(report.outcome).toBe("ready")
    expect(report.admissionWaitMs).toBeGreaterThanOrEqual(20)
    expect(report.attempts).toBe(1)
    expect(h.resources).toEqual({ active: 0, diskUsed: 0 })
  })
  it("bounds persistent memory shortage without allocating", async () => {
    const h = new ResourceSchedulingHarness(true, clock, 5, 1)
    h.memoryAvailable = false
    const run = h.start()
    await vi.advanceTimersByTimeAsync(90)
    expect(await run.done).toMatchObject({
      outcome: "timeout",
      attempts: 1,
      admissionWaitMs: 90,
    })
    expect(h.resources).toEqual({ active: 0, diskUsed: 0 })
  })
  it("records the fake allocator's immediate shortage in the OFF control", async () => {
    const h = new ResourceSchedulingHarness(false, clock, 1, 1)
    const report = await h.start().done
    expect(report).toMatchObject({
      outcome: "shortage",
      attempts: 1,
      admissionWaitMs: 0,
    })
    expect(h.summary().shortageFailures).toBe(1)
    expect(h.resources.diskUsed).toBe(0)
  })
  it.each(["cancel", "lease loss"])("stops a waiting task on %s", async () => {
    const h = new ResourceSchedulingHarness(true, clock, 5, 1)
    h.memoryAvailable = false
    const controller = new AbortController()
    const run = h.start(controller.signal)
    await vi.advanceTimersByTimeAsync(1)
    controller.abort()
    expect((await run.done).outcome).toBe("aborted")
    expect(h.resources.diskUsed).toBe(0)
  })
  it("retains uncertain synthetic resources and blocks subsequent allocation", async () => {
    const h = new ResourceSchedulingHarness(true, clock, 5, 1)
    const a = h.start()
    await a.started
    h.cleanupFault = true
    a.finish()
    expect((await a.done).outcome).toBe("cleanup_failed")
    const b = h.start()
    expect((await b.done).outcome).toBe("closed")
    expect(h.resources).toEqual({ active: 1, diskUsed: 1 })
  })
  it("waits through a transient probe failure and recovers on a later poll", async () => {
    const h = new ResourceSchedulingHarness(true, clock, 5, 1)
    h.probeFault = true
    const run = h.start()
    await vi.advanceTimersByTimeAsync(1)
    expect(h.events).toContain("unknown")
    h.probeFault = false
    await vi.advanceTimersByTimeAsync(10)
    await run.started
    run.finish()
    expect((await run.done).outcome).toBe("ready")
    expect(h.resources.diskUsed).toBe(0)
  })
})
