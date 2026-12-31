import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  createProcessCollector,
  nodeProcessSources,
  processGauges,
  readProcessFacts,
  type ProcessSources,
} from "../services/observability/processCollector"
import {
  createReadinessMirror,
  readReadinessFacts,
  readinessGauges,
} from "../services/observability/readinessMirror"
import {
  ReadinessProbe,
  type ReadinessCheck,
} from "../services/production/readiness"
import type { WorkerLoopState } from "../services/shared/workerActivity"

const loop = (state: WorkerLoopState) => ({ state })

function sources(overrides: Partial<ProcessSources> = {}) {
  const calls = { reset: 0, enable: 0, disable: 0, read: 0 }
  const s: ProcessSources = {
    rssBytes: () => 123_456_789,
    heapUsedBytes: () => 4_000_000,
    uptimeSeconds: () => 77.5,
    loops: {
      static: [loop("idle"), loop("busy"), loop("busy")],
      backend: [loop("starting")],
      fullstack: [loop("draining"), loop("stopped")],
    },
    eventLoop: {
      read: () => {
        calls.read += 1
        return { p50: 0.01, p99: 0.05, max: 0.2 }
      },
      reset: () => void (calls.reset += 1),
      enable: () => void (calls.enable += 1),
      disable: () => void (calls.disable += 1),
    },
    ...overrides,
  }
  return { s, calls }
}

describe("process collector", () => {
  it("reports memory, uptime, event-loop quantiles and every loop state of every family", () => {
    const { s, calls } = sources()
    const gauges = processGauges(readProcessFacts(s))
    const find = (name: string, labels?: Record<string, string>) =>
      gauges.find(
        (g) =>
          g.name === name &&
          (!labels ||
            Object.entries(labels).every(([k, v]) => g.labels?.[k] === v)),
      )?.value
    expect(find("peephole_process_resident_memory_bytes")).toBe(123_456_789)
    expect(find("peephole_process_heap_used_bytes")).toBe(4_000_000)
    expect(find("peephole_process_uptime_seconds")).toBe(77.5)
    expect(find("peephole_event_loop_delay_seconds", { quantile: "0.5" })).toBe(
      0.01,
    )
    expect(
      find("peephole_event_loop_delay_seconds", { quantile: "0.99" }),
    ).toBe(0.05)
    expect(find("peephole_event_loop_delay_seconds", { quantile: "max" })).toBe(
      0.2,
    )
    expect(
      find("peephole_worker_loops", { family: "static", state: "busy" }),
    ).toBe(2)
    expect(
      find("peephole_worker_loops", { family: "static", state: "idle" }),
    ).toBe(1)
    expect(
      find("peephole_worker_loops", { family: "static", state: "draining" }),
    ).toBe(0)
    expect(
      find("peephole_worker_loops", { family: "backend", state: "starting" }),
    ).toBe(1)
    expect(
      find("peephole_worker_loops", { family: "fullstack", state: "stopped" }),
    ).toBe(1)
    // 5 states for each of the 3 families: the busy ratio is derived in a query from these
    expect(
      gauges.filter((g) => g.name === "peephole_worker_loops"),
    ).toHaveLength(15)
    expect(calls.read).toBe(1)
    expect(calls.reset).toBe(1) // each window is its own
  })
  it("a family this process did not construct, or a window without samples, is unknown, not zero", () => {
    const { s } = sources({
      loops: { static: [loop("idle")], backend: [] },
      eventLoop: {
        read: () => undefined,
        reset() {},
        enable() {},
        disable() {},
      },
    })
    const gauges = processGauges(readProcessFacts(s))
    expect(
      gauges.some((g) => g.name === "peephole_event_loop_delay_seconds"),
    ).toBe(false)
    expect(
      gauges.filter((g) => g.name === "peephole_worker_loops"),
    ).toHaveLength(5)
    expect(gauges.some((g) => g.labels?.family === "backend")).toBe(false)
    expect(gauges.some((g) => g.labels?.family === "fullstack")).toBe(false)
  })
  it("is a process collector with the standard timing and owns all its series", () => {
    const collector = createProcessCollector(sources().s)
    expect(collector.name).toBe("process")
    expect(collector.timeoutMs).toBeLessThan(collector.intervalMs)
    expect(collector.owned).toHaveLength(3 + 1 + 3 + 15)
  })
  describe("real Node sources", () => {
    it("are finite and plausible, and the event-loop window exists only between enable and disable", async () => {
      const real = nodeProcessSources({ static: [loop("idle")] })
      expect(real.rssBytes()).toBeGreaterThan(1_000_000)
      expect(real.heapUsedBytes()).toBeGreaterThan(100_000)
      expect(real.uptimeSeconds()).toBeGreaterThan(0)
      expect(real.eventLoop.read()).toBeUndefined() // not enabled: no samples, unknown
      real.eventLoop.enable()
      await new Promise((resolve) => setTimeout(resolve, 120))
      const window = real.eventLoop.read()
      expect(window).toBeDefined()
      for (const value of [window?.p50, window?.p99, window?.max])
        expect(Number.isFinite(value) && (value ?? -1) >= 0).toBe(true)
      real.eventLoop.reset()
      real.eventLoop.disable()
    })
  })
})

describe("readiness mirror", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })
  function probe(checks: ReadinessCheck[]) {
    const lines: string[] = []
    return {
      p: new ReadinessProbe({
        checks,
        now: () => Date.now(),
        log: (line) => lines.push(line),
      }),
      lines,
    }
  }

  it("before any evaluation every check is unknown and nothing is claimed", () => {
    const { p } = probe([
      { name: "database", run: () => true },
      { name: "disk", run: () => true },
    ])
    expect(readReadinessFacts(p, 60_000).checks).toEqual([])
    expect(readinessGauges(readReadinessFacts(p, 60_000))).toEqual([])
  })

  it("mirrors the last result of each check as 1 or 0, with the fixed check names as the label", async () => {
    const { p } = probe([
      { name: "database", run: () => true },
      { name: "workers.static", run: () => false },
      { name: "maintenance", run: () => true },
    ])
    await p.isReady()
    expect(readinessGauges(readReadinessFacts(p, 60_000))).toEqual([
      {
        name: "peephole_readiness_check_ok",
        labels: { check: "database" },
        value: 1,
        expiresInMs: 60_000,
      },
      {
        name: "peephole_readiness_check_ok",
        labels: { check: "workers.static" },
        value: 0,
        expiresInMs: 60_000,
      },
      {
        name: "peephole_readiness_check_ok",
        labels: { check: "maintenance" },
        value: 1,
        expiresInMs: 60_000,
      },
    ])
  })

  it("never runs a check, never answers /readyz, and leaves its cache, timeouts and log alone", async () => {
    const run = vi.fn(() => true)
    const { p, lines } = probe([{ name: "database", run }])
    const mirror = createReadinessMirror(p)
    for (let i = 0; i < 10; i += 1) {
      mirror.collect(new AbortController().signal)
      vi.advanceTimersByTime(20_000)
    }
    expect(run).not.toHaveBeenCalled()
    expect(lines).toEqual([])
    await p.isReady()
    expect(run).toHaveBeenCalledTimes(1)
    const answers = async (withMirror: boolean) => {
      const q = probe([{ name: "database", run: vi.fn(() => true) }])
      const m = createReadinessMirror(q.p)
      const out: boolean[] = []
      for (let i = 0; i < 5; i += 1) {
        if (withMirror) m.collect(new AbortController().signal)
        out.push(await q.p.isReady())
        vi.advanceTimersByTime(1_500)
      }
      return { out, lines: q.lines }
    }
    expect(await answers(true)).toEqual(await answers(false))
  })

  it("a result nobody refreshed becomes unknown after 4 intervals instead of staying 'current'", async () => {
    const { p } = probe([{ name: "database", run: () => true }])
    await p.isReady()
    expect(readReadinessFacts(p, 60_000).checks).toHaveLength(1)
    vi.advanceTimersByTime(60_001)
    expect(readReadinessFacts(p, 60_000).checks).toEqual([])
  })

  it("shutdown does not change what the checks last said, and a check outside the fixed names is ignored", async () => {
    const { p } = probe([
      { name: "database", run: () => true },
      { name: "something.else", run: () => true },
    ])
    await p.isReady()
    p.setShuttingDown()
    const facts = readReadinessFacts(p, 60_000)
    expect(facts.checks).toEqual([
      { name: "database", ok: true, remainingMs: 60_000 },
    ])
  })

  it("is a readiness collector with standard timing", () => {
    const { p } = probe([{ name: "database", run: () => true }])
    const mirror = createReadinessMirror(p)
    expect(mirror.name).toBe("readiness")
    expect(mirror.timeoutMs).toBeLessThan(mirror.intervalMs)
    expect(mirror.owned).toHaveLength(6)
  })
})
