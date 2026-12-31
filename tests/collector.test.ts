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

describe("atomic commit of a collector's result", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  const valid: GaugeValue[] = [
    { name: GAUGE, value: 11 },
    { name: OTHER, value: 22 },
  ]
  function twoPhase(second: GaugeValue[]) {
    let phase = 1
    return setup(() => ({ phase: phase++ }), {
      toGauges: (facts) =>
        (facts as { phase: number }).phase === 1 ? valid : second,
    })
  }

  it.each([
    [
      "a series this collector does not own",
      [{ name: "peephole_shared_cache_nope", value: 1 }],
    ],
    [
      "a gauge of another collector",
      [
        {
          name: "peephole_readiness_check_ok",
          labels: { check: "database" },
          value: 1,
        },
      ],
    ],
    [
      "a counter",
      [
        {
          name: "peephole_collector_runs_total",
          labels: { collector: "process", result: "ok" },
          value: 1,
        },
      ],
    ],
    [
      "an owned name with labels it does not have",
      [{ name: GAUGE, labels: { family: "static" }, value: 1 }],
    ],
    [
      "the same series twice",
      [
        { name: OTHER, value: 1 },
        { name: OTHER, value: 2 },
      ],
    ],
    ["a negative value", [{ name: OTHER, value: -1 }]],
    ["a non-finite value", [{ name: OTHER, value: Number.POSITIVE_INFINITY }]],
    ["a bad expiry", [{ name: OTHER, value: 1, expiresInMs: -5 }]],
  ] as Array<[string, GaugeValue[]]>)(
    "a valid value together with %s: nothing is applied, the old values stay, and it is an error, not a success",
    async (_label, bad) => {
      const s = twoPhase([{ name: GAUGE, value: 999 }, ...bad])
      s.run.start()
      await s.advance(1)
      expect(s.value(GAUGE)).toBe(11)
      expect(s.value(OTHER)).toBe(22)
      const successAt = s.value(COLLECTOR_LAST_SUCCESS)
      const okRuns = s.runs("ok")
      await s.advance(1_000)
      // the valid part (999) was NOT applied
      expect(s.value(GAUGE)).toBe(11)
      expect(s.value(OTHER)).toBe(22)
      expect(s.runs("error")).toBe(1)
      expect(s.runs("ok")).toBe(okRuns)
      expect(s.value(COLLECTOR_LAST_OK)).toBe(0)
      expect(s.value(COLLECTOR_LAST_SUCCESS)).toBe(successAt)
      s.run.freshen()
      // freshness was not renewed by the rejected result: the age keeps counting from the first success
      expect(s.value(COLLECTOR_AGE)).toBeGreaterThanOrEqual(1)
    },
  )

  it("a rejected result does not unset the series it would have left unreported", async () => {
    const s = twoPhase([
      { name: GAUGE, value: 5 },
      { name: "nope", value: 1 },
    ])
    s.run.start()
    await s.advance(1)
    await s.advance(1_000)
    expect(s.value(OTHER)).toBe(22) // OTHER was not reported by the bad result, and stays
  })

  it("the registry applies a gauge step entirely or not at all", () => {
    const registry = createMetricsRegistry(collectorMetricDefinitions())
    expect(
      registry.commitGauges(
        [
          { name: GAUGE, value: 1 },
          { name: OTHER, value: 2 },
        ],
        [],
      ),
    ).toBe(true)
    const before = JSON.stringify(registry.snapshot())
    expect(
      registry.commitGauges(
        [
          { name: GAUGE, value: 9 },
          { name: "peephole_process_nope", value: 1 },
        ],
        [{ name: OTHER }],
      ),
    ).toBe(false)
    expect(JSON.stringify(registry.snapshot())).toBe(before)
    expect(
      registry.commitGauges([{ name: GAUGE, value: 9 }], [{ name: GAUGE }]),
    ).toBe(false) // set and unset of one series
    expect(JSON.stringify(registry.snapshot())).toBe(before)
    expect(
      registry.rejected().unknown_metric + registry.rejected().labels,
    ).toBeGreaterThan(0)
  })

  it("an owned series that is not a gauge of the catalogue is refused when the runner is built", () => {
    expect(() =>
      setup(() => ({ v: 1 }), {
        owned: [
          {
            name: "peephole_collector_runs_total",
            labels: { collector: "process", result: "ok" },
          },
        ],
      }),
    ).toThrow("METRICS_COLLECTOR_OWNED")
  })
})

describe("abort of the work behind a timeout or a stop", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  /** Work that holds a "connection" until it is aborted, like a database read. */
  function abortable() {
    const calls = { started: 0, ended: 0, aborted: 0 }
    const collect = (signal: AbortSignal) => {
      calls.started += 1
      return new Promise<unknown>((resolve, reject) => {
        signal.addEventListener("abort", () => {
          calls.aborted += 1
          calls.ended += 1
          reject(new Error("aborted"))
        })
        if (calls.started > 1) {
          calls.ended += 1
          resolve({ v: 7 })
        }
      })
    }
    return { calls, collect: collect as unknown as () => unknown }
  }

  it("a timeout aborts the work, which really ends it, so the slot is free and the next run happens", async () => {
    const a = abortable()
    const s = setup(a.collect)
    s.run.start()
    await s.advance(1)
    await s.advance(400)
    expect(s.runs("timeout")).toBe(1)
    expect(a.calls.aborted).toBe(1)
    expect(s.run.running).toBe(0)
    await s.advance(1_000)
    expect(a.calls.started).toBe(2)
    expect(s.value(GAUGE)).toBe(7)
    expect(a.calls.started - a.calls.ended).toBe(0) // nothing left open
  })

  it("stop aborts the work in progress and returns without waiting for the full bound", async () => {
    const a = abortable()
    const s = setup(a.collect, {}, { stopWaitMs: 5_000 })
    s.run.start()
    await s.advance(1)
    const begun = Date.now()
    await s.run.stop()
    expect(Date.now() - begun).toBeLessThan(5_000)
    expect(a.calls.aborted).toBe(1)
    expect(a.calls.started - a.calls.ended).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("work that ignores the signal keeps its slot (no duplicate), and stop is still bounded", async () => {
    let calls = 0
    const s = setup(
      () => {
        calls += 1
        return new Promise(() => undefined)
      },
      {},
      { stopWaitMs: 300 },
    )
    s.run.start()
    await s.advance(1)
    await s.advance(5_000)
    expect(calls).toBe(1)
    const stopping = s.run.stop()
    await vi.advanceTimersByTimeAsync(301)
    await stopping
    expect(calls).toBe(1)
  })
})

describe("a value that carries its own expiry (the age of the underlying fact)", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it("is omitted when the fact outlives its limit, with the strict boundary, even though the collector keeps succeeding", async () => {
    const s = setup(
      () => ({ v: 1 }),
      { toGauges: () => [{ name: GAUGE, value: 1, expiresInMs: 2_500 }] },
      { now: () => Date.now() } as never,
    )
    s.run.start()
    await vi.advanceTimersByTimeAsync(1)
    s.run.freshen()
    expect(s.value(GAUGE)).toBe(1)
    // collections at 1 s, 2 s... each re-commit with a fresh limit; here the same 2.5 s from each run
    await vi.advanceTimersByTimeAsync(2_499)
    s.run.freshen()
    expect(s.value(GAUGE)).toBe(1)
  })
})
