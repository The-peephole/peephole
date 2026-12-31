import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  COLLECTOR_AGE,
  COLLECTOR_LAST_OK,
  COLLECTOR_LAST_SUCCESS,
  COLLECTOR_RUNS,
  createCollectorRunner,
  type CollectorDefinition,
  type GaugeValue,
} from "../services/observability/collector"
import { collectorMetricDefinitions } from "../services/observability/collectorMetrics"
import { createMetricsRegistry } from "../services/observability/metricsRegistry"

const GAUGE = "peephole_process_uptime_seconds"
const OTHER = "peephole_process_heap_used_bytes"

function setup(
  collect: () => unknown,
  extra: Partial<CollectorDefinition<unknown>> = {},
  runner: Partial<Parameters<typeof createCollectorRunner>[0]> = {},
) {
  const registry = createMetricsRegistry(collectorMetricDefinitions())
  let monotonic = 1_000
  const definition: CollectorDefinition<unknown> = {
    name: "process",
    intervalMs: 1_000,
    timeoutMs: 400,
    collect,
    toGauges: (facts) => {
      const value = facts as { v?: number; w?: number } | null
      return [
        { name: GAUGE, value: value?.v ?? Number.NaN },
        ...(value?.w === undefined
          ? []
          : ([{ name: OTHER, value: value.w }] as GaugeValue[])),
      ]
    },
    owned: [{ name: GAUGE }, { name: OTHER }],
    ...extra,
  }
  const run = createCollectorRunner({
    registry,
    collectors: [definition],
    now: () => monotonic,
    wallNow: () => 1_700_000_000_000,
    ...runner,
  })
  const advance = async (ms: number) => {
    monotonic += ms
    await vi.advanceTimersByTimeAsync(ms)
  }
  const value = (name: string, labels?: Record<string, string>) =>
    registry
      .snapshot()
      .families.find((f) => f.name === name)
      ?.samples.find(
        (s) =>
          !labels || Object.values(labels).every((l, i) => s.labels[i] === l),
      )?.value
  const runs = (result: string) =>
    registry
      .snapshot()
      .families.find((f) => f.name === COLLECTOR_RUNS)
      ?.samples.find((s) => s.labels[0] === "process" && s.labels[1] === result)
      ?.value
  return { registry, run, advance, value, runs }
}

describe("collector runner", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it("before the first run nothing is known: no value, no age, no last_ok, but real zero run counters", () => {
    const s = setup(() => ({ v: 1 }))
    s.run.start()
    expect(s.value(GAUGE)).toBeUndefined()
    expect(s.value(COLLECTOR_AGE)).toBeUndefined()
    expect(s.value(COLLECTOR_LAST_OK)).toBeUndefined()
    expect(s.value(COLLECTOR_LAST_SUCCESS)).toBeUndefined()
    expect(s.runs("ok")).toBe(0)
    expect(s.run.running).toBe(0)
  })

  it("a successful run commits all values, stamps the success and counts it", async () => {
    const s = setup(() => ({ v: 7, w: 3 }))
    s.run.start()
    await s.advance(1)
    expect(s.value(GAUGE)).toBe(7)
    expect(s.value(OTHER)).toBe(3)
    expect(s.value(COLLECTOR_LAST_OK)).toBe(1)
    expect(s.value(COLLECTOR_LAST_SUCCESS)).toBe(1_700_000_000)
    expect(s.runs("ok")).toBe(1)
    s.run.freshen()
    expect(s.value(COLLECTOR_AGE)).toBe(0)
    await s.advance(500)
    s.run.freshen()
    expect(s.value(COLLECTOR_AGE)).toBeCloseTo(0.5, 2)
  })

  it("runs on the interval, never in parallel with itself", async () => {
    let calls = 0
    const s = setup(() => ({ v: ++calls }))
    s.run.start()
    await s.advance(1)
    await s.advance(1_000)
    await s.advance(1_000)
    expect(calls).toBe(3)
    expect(s.value(GAUGE)).toBe(3)
  })

  it("a failing run keeps the previous value, counts the error and shows last_ok 0; recovery restores 1", async () => {
    let mode: "ok" | "throw" | "reject" = "ok"
    let n = 0
    const s = setup(() => {
      n += 1
      if (mode === "throw") throw new Error("secret /x")
      if (mode === "reject") return Promise.reject(new Error("secret"))
      return { v: n }
    })
    s.run.start()
    await s.advance(1)
    expect(s.value(GAUGE)).toBe(1)
    mode = "throw"
    await s.advance(1_000)
    expect(s.value(GAUGE)).toBe(1) // kept, never zero
    expect(s.value(COLLECTOR_LAST_OK)).toBe(0)
    expect(s.runs("error")).toBe(1)
    mode = "reject"
    await s.advance(1_000)
    expect(s.runs("error")).toBe(2)
    expect(s.value(GAUGE)).toBe(1)
    mode = "ok"
    await s.advance(1_000)
    expect(s.value(GAUGE)).toBe(4)
    expect(s.value(COLLECTOR_LAST_OK)).toBe(1)
  })

  it("a first failure leaves everything unknown, not zero", async () => {
    const s = setup(() => Promise.reject(new Error("db down")))
    s.run.start()
    await s.advance(1)
    expect(s.value(GAUGE)).toBeUndefined()
    expect(s.value(COLLECTOR_AGE)).toBeUndefined()
    expect(s.value(COLLECTOR_LAST_OK)).toBe(0)
    expect(s.runs("error")).toBe(1)
  })

  it("commits all values or none: one invalid value rejects the whole run", async () => {
    let bad = false
    const s = setup(() => ({ v: bad ? 5 : 1, w: bad ? Number.NaN : 2 }))
    s.run.start()
    await s.advance(1)
    expect(s.value(OTHER)).toBe(2)
    bad = true
    await s.advance(1_000)
    expect(s.value(GAUGE)).toBe(1)
    expect(s.value(OTHER)).toBe(2)
    expect(s.runs("error")).toBe(1)
    const negative = setup(() => ({ v: 1, w: -1 }))
    negative.run.start()
    await negative.advance(1)
    expect(negative.value(GAUGE)).toBeUndefined()
  })

  it("a throwing toGauges is an error, not a crash", async () => {
    const s = setup(() => ({ v: 1 }), {
      toGauges: () => {
        throw new Error("boom")
      },
    })
    s.run.start()
    await s.advance(1)
    expect(s.runs("error")).toBe(1)
    await s.advance(1_000)
    expect(s.runs("error")).toBe(2)
  })

  it("a series a successful run does not report becomes unknown", async () => {
    let withOther = true
    const s = setup(() => (withOther ? { v: 1, w: 9 } : { v: 2 }))
    s.run.start()
    await s.advance(1)
    expect(s.value(OTHER)).toBe(9)
    withOther = false
    await s.advance(1_000)
    expect(s.value(GAUGE)).toBe(2)
    expect(s.value(OTHER)).toBeUndefined()
  })

  describe("timeouts", () => {
    it("a run that never settles is one timeout; no second run starts however many intervals pass", async () => {
      let calls = 0
      const s = setup(() => {
        calls += 1
        return new Promise(() => undefined)
      })
      s.run.start()
      await s.advance(1)
      await s.advance(400)
      expect(s.runs("timeout")).toBe(1)
      expect(s.value(COLLECTOR_LAST_OK)).toBe(0)
      for (let i = 0; i < 20; i += 1) await s.advance(1_000)
      expect(calls).toBe(1)
      expect(s.runs("timeout")).toBe(1)
      expect(s.run.running).toBe(1)
    })

    it("a late result of a timed-out run is discarded, the slot is freed, and the next run works", async () => {
      let release: ((value: unknown) => void) | undefined
      let calls = 0
      const s = setup(() => {
        calls += 1
        if (calls === 1)
          return new Promise((resolve) => {
            release = resolve
          })
        return { v: 42 }
      })
      s.run.start()
      await s.advance(1)
      await s.advance(400)
      expect(s.runs("timeout")).toBe(1)
      release?.({ v: 999 }) // too late
      await s.advance(1)
      expect(s.value(GAUGE)).toBeUndefined()
      expect(s.runs("ok")).toBe(0)
      expect(s.run.running).toBe(0)
      await s.advance(1_000)
      expect(s.value(GAUGE)).toBe(42)
      expect(calls).toBe(2)
    })

    it("a slow run that ends before the timeout is a normal success", async () => {
      const s = setup(
        () =>
          new Promise((resolve) => setTimeout(() => resolve({ v: 5 }), 300)),
      )
      s.run.start()
      await s.advance(1)
      await s.advance(300)
      expect(s.value(GAUGE)).toBe(5)
      expect(s.runs("timeout")).toBe(0)
    })

    it("refuses timings that could overlap or never time out", () => {
      for (const timing of [
        { intervalMs: 1_000, timeoutMs: 1_000 },
        { intervalMs: 1_000, timeoutMs: 0 },
        { intervalMs: 0, timeoutMs: 1 },
        { intervalMs: Number.NaN, timeoutMs: 1 },
      ])
        expect(() => setup(() => ({ v: 1 }), timing)).toThrow(
          "METRICS_COLLECTOR_TIMING",
        )
    })
  })

  describe("stale values", () => {
    it("serves the last good value up to 4 intervals, then omits it while the age keeps growing", async () => {
      let healthy = true
      const s = setup(() =>
        healthy ? { v: 5 } : Promise.reject(new Error("down")),
      )
      s.run.start()
      await s.advance(1)
      healthy = false
      await s.advance(3_000)
      s.run.freshen()
      expect(s.value(GAUGE)).toBe(5) // 3 s old: still served
      expect(s.value(COLLECTOR_AGE)).toBeGreaterThan(2.9)
      await s.advance(1_100)
      s.run.freshen()
      expect(s.value(GAUGE)).toBeUndefined() // 4.1 s: omitted, not zero
      expect(s.value(COLLECTOR_LAST_OK)).toBe(0)
      const age = s.value(COLLECTOR_AGE) ?? 0
      await s.advance(2_000)
      s.run.freshen()
      expect(s.value(COLLECTOR_AGE) ?? 0).toBeGreaterThan(age)
    })

    it("a recovery makes the value known again", async () => {
      let healthy = false
      const s = setup(() => (healthy ? { v: 8 } : { v: 1 }))
      s.run.start()
      await s.advance(1)
      healthy = true
      await s.advance(1_000)
      expect(s.value(GAUGE)).toBe(8)
    })
  })

  describe("stop", () => {
    it("clears every timer, starts nothing afterwards, and is idempotent", async () => {
      let calls = 0
      const s = setup(() => ({ v: ++calls }))
      s.run.start()
      await s.advance(1)
      expect(vi.getTimerCount()).toBeGreaterThan(0)
      await s.run.stop()
      await s.run.stop()
      expect(vi.getTimerCount()).toBe(0)
      await s.advance(10_000)
      expect(calls).toBe(1)
      s.run.start()
      expect(vi.getTimerCount()).toBe(0)
    })

    it("a run in progress does not block stop for longer than the bound, and its late result commits nothing", async () => {
      let release: ((value: unknown) => void) | undefined
      const s = setup(
        () =>
          new Promise((resolve) => {
            release = resolve
          }),
        {},
        { stopWaitMs: 300 },
      )
      s.run.start()
      await s.advance(1)
      const stopping = s.run.stop()
      await vi.advanceTimersByTimeAsync(299)
      let done = false
      void stopping.then(() => (done = true))
      await vi.advanceTimersByTimeAsync(0)
      expect(done).toBe(false)
      await vi.advanceTimersByTimeAsync(2)
      await stopping
      expect(done).toBe(true)
      expect(vi.getTimerCount()).toBe(0)
      release?.({ v: 123 })
      await vi.advanceTimersByTimeAsync(10)
      expect(s.value(GAUGE)).toBeUndefined()
      expect(s.runs("ok")).toBe(0)
    })

    it("a run that finishes during stop is waited for, and commits nothing", async () => {
      let release: ((value: unknown) => void) | undefined
      const s = setup(
        () =>
          new Promise((resolve) => {
            release = resolve
          }),
      )
      s.run.start()
      await s.advance(1)
      const stopping = s.run.stop()
      release?.({ v: 5 })
      await stopping
      expect(s.value(GAUGE)).toBeUndefined()
    })
  })

  it("freshen never throws, whatever the registry has", () => {
    const s = setup(() => ({ v: 1 }))
    expect(() => s.run.freshen()).not.toThrow()
  })
})
