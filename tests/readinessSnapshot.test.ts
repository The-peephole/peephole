import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  ReadinessProbe,
  type ReadinessCheck,
} from "../services/production/readiness"

describe("ReadinessProbe.snapshot (read-only accessor for the metrics mirror)", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  function probe(
    checks: ReadinessCheck[],
    extra: Partial<ConstructorParameters<typeof ReadinessProbe>[0]> = {},
  ) {
    const lines: string[] = []
    const p = new ReadinessProbe({
      checks,
      now: () => Date.now(),
      log: (line) => lines.push(line),
      ...extra,
    })
    return { p, lines }
  }

  it("is unknown before the first evaluation, which is not failing and not ok", () => {
    const run = vi.fn(() => true)
    const { p, lines } = probe([
      { name: "database", run },
      { name: "disk", run },
    ])
    expect(p.snapshot()).toEqual({
      shuttingDown: false,
      ready: "unknown",
      checks: [
        { name: "database", state: "unknown", ageMs: undefined },
        { name: "disk", state: "unknown", ageMs: undefined },
      ],
    })
    expect(run).not.toHaveBeenCalled()
    expect(lines).toEqual([])
  })

  it("reads the last result of each check and its age, without running anything", async () => {
    let healthy = true
    const database = vi.fn(() => true)
    const disk = vi.fn(() => healthy)
    const { p } = probe([
      { name: "database", run: database },
      { name: "disk", run: disk },
    ])
    await p.isReady()
    vi.advanceTimersByTime(500)
    const first = p.snapshot()
    expect(first.ready).toBe(true)
    expect(first.checks).toEqual([
      { name: "database", state: "ok", ageMs: 500 },
      { name: "disk", state: "ok", ageMs: 500 },
    ])
    healthy = false
    vi.advanceTimersByTime(2_000)
    // taking snapshots never evaluates: the stale result is still what is reported
    for (let i = 0; i < 5; i += 1) p.snapshot()
    expect(database).toHaveBeenCalledTimes(1)
    expect(p.snapshot().checks[1]).toEqual({
      name: "disk",
      state: "ok",
      ageMs: 2_500,
    })
    await p.isReady() // the real evaluation, started by /readyz, not by the snapshot
    expect(p.snapshot()).toMatchObject({
      ready: false,
      checks: [
        { name: "database", state: "ok", ageMs: 0 },
        { name: "disk", state: "failing", ageMs: 0 },
      ],
    })
  })

  it("a check that throws, times out or is still outstanding is failing, as /readyz judges it", async () => {
    const never = new Promise<boolean>(() => undefined)
    const { p } = probe(
      [
        { name: "throws", run: () => Promise.reject(new Error("secret")) },
        { name: "hangs", run: () => never },
        { name: "fine", run: () => true },
      ],
      { checkTimeoutMs: 100 },
    )
    const pending = p.isReady()
    await vi.advanceTimersByTimeAsync(150)
    await expect(pending).resolves.toBe(false)
    expect(p.snapshot().checks.map((c) => [c.name, c.state])).toEqual([
      ["throws", "failing"],
      ["hangs", "failing"],
      ["fine", "ok"],
    ])
    // while the hung run is outstanding the next evaluation reports failing without starting another
    vi.advanceTimersByTime(3_000)
    const again = p.isReady()
    await vi.advanceTimersByTimeAsync(150)
    await again
    expect(p.snapshot().checks[1]?.state).toBe("failing")
  })

  it("cannot be used to change the probe: it is a frozen copy", async () => {
    const { p } = probe([{ name: "database", run: () => true }])
    await p.isReady()
    const snap = p.snapshot()
    expect(Object.isFrozen(snap)).toBe(true)
    expect(Object.isFrozen(snap.checks)).toBe(true)
    expect(Object.isFrozen(snap.checks[0])).toBe(true)
    expect(() => {
      ;(snap.checks as unknown as unknown[]).push({})
    }).toThrow()
    expect(() => {
      ;(snap as unknown as { ready: boolean }).ready = false
    }).toThrow()
    expect(() => {
      ;(snap.checks[0] as unknown as { state: string }).state = "failing"
    }).toThrow()
    expect(p.snapshot()).not.toBe(snap)
    expect(p.snapshot().checks[0]?.state).toBe("ok")
  })

  it("shutdown: not ready and shutting down immediately, last check results kept as they were", async () => {
    const run = vi.fn(() => true)
    const { p } = probe([{ name: "database", run }])
    await p.isReady()
    p.setShuttingDown()
    expect(p.snapshot()).toMatchObject({
      shuttingDown: true,
      ready: false,
      checks: [{ name: "database", state: "ok" }],
    })
    // same as isReady(): no evaluation after shutdown began, so no new results either
    await expect(p.isReady()).resolves.toBe(false)
    expect(run).toHaveBeenCalledTimes(1)
  })

  it("shutdown before the first evaluation: not ready, checks unknown", () => {
    const { p } = probe([{ name: "database", run: () => true }])
    p.setShuttingDown()
    expect(p.snapshot()).toMatchObject({
      shuttingDown: true,
      ready: false,
      checks: [{ name: "database", state: "unknown" }],
    })
  })

  it("an evaluation that finishes after shutdown began records nothing", async () => {
    let release: (() => void) | undefined
    const { p } = probe([
      {
        name: "database",
        run: () =>
          new Promise<boolean>((resolve) => {
            release = () => resolve(true)
          }),
      },
    ])
    const pending = p.isReady()
    await vi.advanceTimersByTimeAsync(10)
    p.setShuttingDown()
    release?.()
    await expect(pending).resolves.toBe(false)
    expect(p.snapshot().checks[0]?.state).toBe("unknown")
  })

  it("does not change the answers, the log or the number of check runs of /readyz", async () => {
    const sequence = async (withSnapshots: boolean) => {
      let healthy = true
      const run = vi.fn(() => healthy)
      const { p, lines } = probe([{ name: "disk", run }])
      const answers: boolean[] = []
      for (let i = 0; i < 6; i += 1) {
        if (withSnapshots) p.snapshot()
        answers.push(await p.isReady())
        if (i === 2) healthy = false
        vi.advanceTimersByTime(1_500)
        if (withSnapshots) p.snapshot()
      }
      p.setShuttingDown()
      answers.push(await p.isReady())
      return { answers, lines, runs: run.mock.calls.length }
    }
    expect(await sequence(true)).toEqual(await sequence(false))
  })
})

describe("MaintenanceHeartbeat.ageMs (read-only, for the maintenance tick age metric)", () => {
  it("is the time since the last finished tick, grows with the clock and resets on a finished tick, and changes no state", async () => {
    const { MaintenanceHeartbeat } =
      await import("../services/production/readiness")
    let now = 1_000
    const heartbeat = new MaintenanceHeartbeat(() => now)
    expect(heartbeat.ageMs()).toBe(0)
    now += 5_000
    expect(heartbeat.ageMs()).toBe(5_000)
    expect(heartbeat.ageMs()).toBe(5_000) // reading does not reset it
    expect(heartbeat.healthy(60_000)).toBe(true)
    heartbeat.tickFinished()
    expect(heartbeat.ageMs()).toBe(0)
    now -= 10 // a clock that stepped back is never a negative age
    expect(heartbeat.ageMs()).toBe(0)
  })
})
