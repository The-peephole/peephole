import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  MaintenanceHeartbeat,
  ReadinessProbe,
  databaseCheck,
  diskCheck,
  maintenanceCheck,
  workerFamilyCheck,
  type ReadinessCheck,
} from "../services/production/readiness"
import { WorkerLoopActivityTracker } from "../services/shared/workerActivity"

describe("ReadinessProbe", () => {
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

  it("is ready when every check passes, and caches the answer", async () => {
    const run = vi.fn(async () => true)
    const { p, lines } = probe([{ name: "database", run }])
    await expect(p.isReady()).resolves.toBe(true)
    await expect(p.isReady()).resolves.toBe(true)
    expect(run).toHaveBeenCalledTimes(1)
    vi.setSystemTime(Date.now() + 2_001)
    await expect(p.isReady()).resolves.toBe(true)
    expect(run).toHaveBeenCalledTimes(2)
    expect(lines).toEqual(["[peephole] readiness: ready"])
  })

  it("is not ready when any check fails, naming only the failing checks once per change", async () => {
    let diskOk = false
    const { p, lines } = probe([
      { name: "database", run: () => true },
      { name: "disk", run: () => diskOk },
      { name: "workers.static", run: () => false },
    ])
    await expect(p.isReady()).resolves.toBe(false)
    vi.setSystemTime(Date.now() + 3_000)
    await expect(p.isReady()).resolves.toBe(false)
    expect(lines).toEqual([
      "[peephole] readiness: not ready (disk,workers.static)",
    ])
    diskOk = true
    vi.setSystemTime(Date.now() + 3_000)
    await p.isReady()
    expect(lines.at(-1)).toBe(
      "[peephole] readiness: not ready (workers.static)",
    )
  })

  it("shares one evaluation between concurrent requests", async () => {
    const run = vi.fn(async () => true)
    const { p } = probe([{ name: "database", run }])
    const answers = await Promise.all(
      Array.from({ length: 50 }, () => p.isReady()),
    )
    expect(answers.every((a) => a === true)).toBe(true)
    expect(run).toHaveBeenCalledTimes(1)
  })

  it("counts a timed-out check as not ready and never stacks runs behind a hung one", async () => {
    let started = 0
    let release!: () => void
    const hung = new Promise<boolean>(
      (resolve) => (release = () => resolve(true)),
    )
    const { p } = probe([
      {
        name: "database",
        run: () => {
          started += 1
          return hung
        },
      },
    ])

    const first = p.isReady()
    await vi.advanceTimersByTimeAsync(1_000)
    await expect(first).resolves.toBe(false)
    expect(started).toBe(1)

    // many more requests over many cache periods: still exactly one run
    for (let i = 0; i < 30; i += 1) {
      vi.setSystemTime(Date.now() + 2_001)
      await expect(p.isReady()).resolves.toBe(false)
    }
    expect(started).toBe(1)

    // the hung run settles: the next evaluation starts a fresh run and recovers
    release()
    await vi.advanceTimersByTimeAsync(0)
    vi.setSystemTime(Date.now() + 2_001)
    await expect(p.isReady()).resolves.toBe(true)
    expect(started).toBe(2)
  })

  it("a hung check does not block the others and each check keeps its own single run", async () => {
    let fastRuns = 0
    const { p } = probe([
      { name: "database", run: () => new Promise<boolean>(() => undefined) },
      {
        name: "disk",
        run: () => {
          fastRuns += 1
          return true
        },
      },
    ])
    const answer = p.isReady()
    await vi.advanceTimersByTimeAsync(1_000)
    await expect(answer).resolves.toBe(false)
    vi.setSystemTime(Date.now() + 2_001)
    await p.isReady()
    expect(fastRuns).toBe(2)
  })

  it("answers not ready the moment shutdown begins, even with a fresh cached healthy result", async () => {
    const run = vi.fn(async () => true)
    const { p, lines } = probe([{ name: "database", run }])
    await expect(p.isReady()).resolves.toBe(true)
    p.setShuttingDown()
    await expect(p.isReady()).resolves.toBe(false)
    expect(run).toHaveBeenCalledTimes(1)
    expect(lines.at(-1)).toBe("[peephole] readiness: not ready (shutting down)")
    p.setShuttingDown()
    expect(lines.filter((l) => l.includes("shutting down"))).toHaveLength(1)
  })

  it("an evaluation already running when shutdown begins cannot report ready afterwards", async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    const { p } = probe([
      {
        name: "database",
        run: async () => {
          await gate
          return true
        },
      },
    ])
    const answer = p.isReady()
    await vi.advanceTimersByTimeAsync(10)
    p.setShuttingDown()
    release()
    await expect(answer).resolves.toBe(false)
    await expect(p.isReady()).resolves.toBe(false)
  })

  it("a throwing check is a failure and its message never reaches the log", async () => {
    const { p, lines } = probe([
      {
        name: "database",
        run: () => {
          throw new Error(
            "connect postgres://svc:hunter2@db.internal/peephole failed",
          )
        },
      },
      {
        name: "disk",
        run: async () => {
          throw Object.assign(new Error("/var/lib/peephole/jobs: EIO"), {
            code: "EIO",
          })
        },
      },
    ])
    await expect(p.isReady()).resolves.toBe(false)
    expect(lines).toEqual(["[peephole] readiness: not ready (database,disk)"])
    expect(lines.join("")).not.toMatch(/hunter2|postgres:|var\/lib|EIO/)
  })

  it("survives a failing logger", async () => {
    const p = new ReadinessProbe({
      checks: [{ name: "database", run: () => false }],
      log: () => {
        throw new Error("log sink down")
      },
    })
    await expect(p.isReady()).resolves.toBe(false)
    expect(() => p.setShuttingDown()).not.toThrow()
  })

  it("accepts only short fixed check names", () => {
    for (const name of [
      "Database",
      "disk space",
      "../x",
      "",
      "a".repeat(41),
      "db1",
    ]) {
      expect(
        () => new ReadinessProbe({ checks: [{ name, run: () => true }] }),
      ).toThrow(/fixed identifiers/)
    }
    expect(
      () =>
        new ReadinessProbe({
          checks: [{ name: "workers.fullstack", run: () => true }],
        }),
    ).not.toThrow()
  })
})

describe("readiness checks", () => {
  it("databaseCheck needs every ping to succeed and treats a rejection as failure", async () => {
    await expect(
      databaseCheck([async () => true, async () => true]).run(),
    ).resolves.toBe(true)
    await expect(
      databaseCheck([async () => true, async () => false]).run(),
    ).resolves.toBe(false)
    await expect(
      databaseCheck([async () => Promise.reject(new Error("closed"))]).run(),
    ).rejects.toThrow()
  })

  it("only constructed worker families are checked", () => {
    expect(workerFamilyCheck("static", [])).toBeUndefined()
    const check = workerFamilyCheck("backend", [
      new WorkerLoopActivityTracker(),
    ])
    expect(check?.name).toBe("workers.backend")
  })

  it("a worker family is unhealthy as soon as one of its loops is", async () => {
    let t = 0
    const healthy = new WorkerLoopActivityTracker(() => t)
    const stale = new WorkerLoopActivityTracker(() => t)
    healthy.polling(1_000)
    stale.polling(1_000)
    const check = workerFamilyCheck("static", [healthy, stale])!
    expect(await check.run()).toBe(true)
    t = 20_000
    healthy.polling(1_000)
    expect(await check.run()).toBe(false)
  })

  it("diskCheck uses the allocator rule and is omitted when the manager has none", async () => {
    expect(diskCheck({})).toBeUndefined()
    await expect(
      diskCheck({ hasAdmissionHeadroom: async () => true })!.run(),
    ).resolves.toBe(true)
    await expect(
      diskCheck({ hasAdmissionHeadroom: async () => false })!.run(),
    ).resolves.toBe(false)
  })

  it("diskCheck asks with the bytes one real job reserves", async () => {
    const asked: Array<number | undefined> = []
    const check = diskCheck(
      {
        hasAdmissionHeadroom: async (bytes) => {
          asked.push(bytes)
          return true
        },
      },
      async () => 123,
    )!
    await check.run()
    expect(asked).toEqual([123])
  })

  it("maintenance is unhealthy only after max(5 intervals, 10 minutes) without a finished tick", () => {
    let t = 0
    const heartbeat = new MaintenanceHeartbeat(() => t)
    t = 10 * 60_000
    expect(heartbeat.healthy(60_000)).toBe(true)
    t += 1
    expect(heartbeat.healthy(60_000)).toBe(false)
    heartbeat.tickFinished()
    expect(heartbeat.healthy(60_000)).toBe(true)
    // a long interval stretches the allowance
    t += 5 * 3_600_000
    expect(heartbeat.healthy(3_600_000)).toBe(true)
    t += 1
    expect(heartbeat.healthy(3_600_000)).toBe(false)
    expect(maintenanceCheck(heartbeat, 3_600_000).name).toBe("maintenance")
  })
})
