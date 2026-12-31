import { describe, expect, it } from "vitest"

import {
  MAX_SERIES,
  METRICS_SNAPSHOT_SCHEMA,
  combineSnapshots,
  computeSeriesCount,
  createMetricsRegistry,
  exposedNames,
  type MetricDefinition,
  type MetricsSnapshot,
} from "../services/observability/metricsRegistry"

const DEFS: readonly MetricDefinition[] = [
  {
    name: "peephole_t_events_total",
    type: "counter",
    help: "Test counter.",
    labels: [{ name: "kind", values: ["a", "b"] }],
  },
  { name: "peephole_t_plain_total", type: "counter", help: "Plain counter." },
  {
    name: "peephole_t_level",
    type: "gauge",
    help: "Test gauge.",
    labels: [{ name: "zone", values: ["x", "y"] }],
  },
  { name: "peephole_t_size", type: "gauge", help: "Plain gauge." },
  {
    name: "peephole_t_latency_seconds",
    type: "histogram",
    help: "Test histogram.",
    labels: [{ name: "op", values: ["read", "write"] }],
    buckets: [0.1, 1, 10],
  },
]

const make = () => createMetricsRegistry(DEFS)
const family = (snapshot: MetricsSnapshot, name: string) => {
  const found = snapshot.families.find((f) => f.name === name)
  if (!found) throw new Error(`no family ${name}`)
  return found
}

describe("definitions are validated at construction", () => {
  const base: MetricDefinition = {
    name: "peephole_t_ok_total",
    type: "counter",
    help: "Fine.",
  }
  const bad = (definition: unknown) => () =>
    createMetricsRegistry([definition as MetricDefinition])

  it("accepts a valid catalogue and counts every exposed series", () => {
    // counters 2 + 1, gauges 2 + 1, histogram 2 combinations x (3 bounds + Inf + sum + count)
    expect(computeSeriesCount(DEFS)).toBe(2 + 1 + 2 + 1 + 2 * 6)
    expect(make().seriesCount).toBe(18)
  })
  it.each([
    ["a name outside the namespace", { ...base, name: "other_total" }],
    ["an upper-case name", { ...base, name: "peephole_Bad_total" }],
    ["a name with a path", { ...base, name: "peephole_../etc_total" }],
    ["a counter without _total", { ...base, name: "peephole_t_ok" }],
    [
      "a histogram named like a sample",
      {
        name: "peephole_t_x_bucket",
        type: "histogram",
        help: "H.",
        buckets: [1],
      },
    ],
    ["an unknown type", { ...base, type: "summary" }],
    ["help with a newline", { ...base, help: "a\nb" }],
    ["help with a quote", { ...base, help: 'a"b' }],
    ["empty help", { ...base, help: "" }],
    ["a label named le", { ...base, labels: [{ name: "le", values: ["a"] }] }],
    [
      "an upper-case label",
      { ...base, labels: [{ name: "Kind", values: ["a"] }] },
    ],
    [
      "a label with no values",
      { ...base, labels: [{ name: "kind", values: [] }] },
    ],
    [
      "a label value with a space",
      { ...base, labels: [{ name: "kind", values: ["a b"] }] },
    ],
    [
      "a label value with a slash",
      { ...base, labels: [{ name: "kind", values: ["/var/lib"] }] },
    ],
    [
      "a label value with a quote",
      { ...base, labels: [{ name: "kind", values: ['a"b'] }] },
    ],
    [
      "a label value that is too long",
      { ...base, labels: [{ name: "kind", values: ["a".repeat(41)] }] },
    ],
    [
      "a duplicate label value",
      { ...base, labels: [{ name: "kind", values: ["a", "a"] }] },
    ],
    [
      "a duplicate label name",
      {
        ...base,
        labels: [
          { name: "kind", values: ["a"] },
          { name: "kind", values: ["b"] },
        ],
      },
    ],
    ["buckets on a counter", { ...base, buckets: [1] }],
    [
      "a histogram without buckets",
      { name: "peephole_t_h_seconds", type: "histogram", help: "H." },
    ],
    [
      "buckets that are not increasing",
      {
        name: "peephole_t_h_seconds",
        type: "histogram",
        help: "H.",
        buckets: [1, 1],
      },
    ],
    [
      "a zero bucket",
      {
        name: "peephole_t_h_seconds",
        type: "histogram",
        help: "H.",
        buckets: [0, 1],
      },
    ],
    [
      "an infinite bucket",
      {
        name: "peephole_t_h_seconds",
        type: "histogram",
        help: "H.",
        buckets: [1, Infinity],
      },
    ],
    [
      "a NaN bucket",
      {
        name: "peephole_t_h_seconds",
        type: "histogram",
        help: "H.",
        buckets: [Number.NaN],
      },
    ],
    [
      "more than 128 label combinations",
      {
        ...base,
        labels: [
          {
            name: "kind",
            values: Array.from({ length: 129 }, (_, i) => `v${String(i)}`),
          },
        ],
      },
    ],
  ])("rejects %s", (_label, definition) => {
    expect(bad(definition)).toThrow(/^METRICS_DEFINITION_/)
  })
  it("rejects duplicate names and a histogram that collides with a counter sample", () => {
    expect(() => createMetricsRegistry([base, base])).toThrow(
      "METRICS_DEFINITION_DUPLICATE_NAME",
    )
    expect(() =>
      createMetricsRegistry([
        {
          name: "peephole_t_h_seconds",
          type: "histogram",
          help: "H.",
          buckets: [1],
        },
        { name: "peephole_t_h_seconds_sum", type: "gauge", help: "G." },
      ]),
    ).toThrow("METRICS_DEFINITION_DUPLICATE_NAME")
  })
  it("refuses a catalogue above the series cap, by the count of exposed lines", () => {
    expect(() => createMetricsRegistry(DEFS, { maxSeries: 17 })).toThrow(
      "METRICS_DEFINITION_SERIES_CAP",
    )
    expect(createMetricsRegistry(DEFS, { maxSeries: 18 }).seriesCount).toBe(18)
    expect(MAX_SERIES).toBe(600)
  })
  it("copies the definitions: later changes to the inputs change nothing", () => {
    const values = ["a", "b"]
    const mutable: MetricDefinition = {
      name: "peephole_t_copy_total",
      type: "counter",
      help: "Copy.",
      labels: [{ name: "kind", values }],
    }
    const registry = createMetricsRegistry([mutable])
    values.push("c", "d")
    expect(registry.inc("peephole_t_copy_total", { kind: "c" })).toBe(false)
    expect(registry.seriesCount).toBe(2)
    expect(Object.isFrozen(registry.definitions)).toBe(true)
  })
})

describe("counters", () => {
  it("start at a real zero and only increase", () => {
    const registry = make()
    const get = () =>
      family(registry.snapshot(), "peephole_t_events_total").samples.map(
        (s) => s.value,
      )
    expect(get()).toEqual([0, 0])
    expect(registry.inc("peephole_t_events_total", { kind: "a" })).toBe(true)
    expect(registry.inc("peephole_t_events_total", { kind: "a" }, 2.5)).toBe(
      true,
    )
    expect(registry.inc("peephole_t_events_total", { kind: "b" }, 0)).toBe(true)
    expect(get()).toEqual([3.5, 0])
    expect(registry.inc("peephole_t_plain_total")).toBe(true)
    expect(
      family(registry.snapshot(), "peephole_t_plain_total").samples[0]?.value,
    ).toBe(1)
  })
  it.each([
    -1,
    Number.NaN,
    Infinity,
    -Infinity,
    "1",
    null,
    {},
    [],
    1n,
    Symbol("x"),
  ])("rejects the increment %s and changes nothing", (by) => {
    const registry = make()
    registry.inc("peephole_t_plain_total", undefined, 5)
    const before = JSON.stringify(registry.snapshot())
    expect(registry.inc("peephole_t_plain_total", undefined, by as never)).toBe(
      false,
    )
    expect(JSON.stringify(registry.snapshot())).toBe(before)
    expect(registry.rejected().value).toBe(1)
  })
  it("never decreases over any sequence of accepted and rejected calls", () => {
    const registry = make()
    let previous = 0
    const inputs = [1, -3, 2, Number.NaN, 0.5, Infinity, 7, -0.1, 4]
    for (const by of inputs) {
      registry.inc("peephole_t_plain_total", undefined, by)
      const now = family(registry.snapshot(), "peephole_t_plain_total")
        .samples[0]?.value as number
      expect(now).toBeGreaterThanOrEqual(previous)
      previous = now
    }
    expect(previous).toBe(1 + 2 + 0.5 + 7 + 4)
  })
  it("saturates at the largest safe integer instead of overflowing", () => {
    const registry = make()
    registry.inc("peephole_t_plain_total", undefined, Number.MAX_SAFE_INTEGER)
    registry.inc("peephole_t_plain_total", undefined, Number.MAX_SAFE_INTEGER)
    expect(
      family(registry.snapshot(), "peephole_t_plain_total").samples[0]?.value,
    ).toBe(Number.MAX_SAFE_INTEGER)
  })
})

describe("gauges", () => {
  it("are unknown until set, never zero", () => {
    const registry = make()
    expect(family(registry.snapshot(), "peephole_t_level").samples).toEqual([])
    expect(family(registry.snapshot(), "peephole_t_size").samples).toEqual([])
    expect(registry.set("peephole_t_size", undefined, 0)).toBe(true)
    expect(family(registry.snapshot(), "peephole_t_size").samples).toEqual([
      { labels: [], value: 0 },
    ])
  })
  it("update, go negative, and return to unknown", () => {
    const registry = make()
    registry.set("peephole_t_level", { zone: "y" }, 3)
    registry.set("peephole_t_level", { zone: "y" }, -2.5)
    expect(family(registry.snapshot(), "peephole_t_level").samples).toEqual([
      { labels: ["y"], value: -2.5 },
    ])
    expect(registry.unset("peephole_t_level", { zone: "y" })).toBe(true)
    expect(family(registry.snapshot(), "peephole_t_level").samples).toEqual([])
  })
  it.each([Number.NaN, Infinity, -Infinity, "3", null, undefined, {}, 3n])(
    "rejects the value %s and keeps the previous one",
    (value) => {
      const registry = make()
      registry.set("peephole_t_size", undefined, 9)
      expect(registry.set("peephole_t_size", undefined, value as never)).toBe(
        false,
      )
      expect(
        family(registry.snapshot(), "peephole_t_size").samples[0]?.value,
      ).toBe(9)
    },
  )
})

describe("histograms", () => {
  const read = (registry: ReturnType<typeof make>, op: string) => {
    const sample = family(
      registry.snapshot(),
      "peephole_t_latency_seconds",
    ).samples.find((s) => s.labels[0] === op)
    if (!sample) throw new Error("no sample")
    return sample
  }
  it("put a value on a bound into that bucket (le semantics) and above the last bound into the overflow", () => {
    const registry = make()
    for (const value of [0, 0.1, 0.1000001, 1, 5, 10, 10.0001, 1e9]) {
      registry.observe("peephole_t_latency_seconds", { op: "read" }, value)
    }
    const sample = read(registry, "read")
    expect(sample.bucketCounts).toEqual([2, 2, 2, 2])
    expect(sample.count).toBe(8)
    expect(sample.bucketCounts?.reduce((a, b) => a + b, 0)).toBe(sample.count)
    expect(sample.sum).toBeCloseTo(
      0 + 0.1 + 0.1000001 + 1 + 5 + 10 + 10.0001 + 1e9,
      3,
    )
    expect(read(registry, "write").count).toBe(0)
  })
  it.each([-0.001, Number.NaN, Infinity, -Infinity, "1", null, {}, 2n])(
    "rejects the observation %s and changes nothing",
    (value) => {
      const registry = make()
      registry.observe("peephole_t_latency_seconds", { op: "read" }, 0.5)
      const before = JSON.stringify(registry.snapshot())
      expect(
        registry.observe(
          "peephole_t_latency_seconds",
          { op: "read" },
          value as never,
        ),
      ).toBe(false)
      expect(JSON.stringify(registry.snapshot())).toBe(before)
    },
  )
  it("keeps the sum finite", () => {
    const registry = make()
    registry.observe(
      "peephole_t_latency_seconds",
      { op: "read" },
      Number.MAX_VALUE,
    )
    registry.observe(
      "peephole_t_latency_seconds",
      { op: "read" },
      Number.MAX_VALUE,
    )
    expect(Number.isFinite(read(registry, "read").sum)).toBe(true)
    expect(read(registry, "read").count).toBe(2)
  })
})

describe("the series set can not grow", () => {
  const hostile: Array<[string, () => unknown[]]> = [
    ["unknown metric", () => ["peephole_t_nope", { kind: "a" }]],
    ["prototype name", () => ["__proto__", { kind: "a" }]],
    ["constructor name", () => ["constructor", { kind: "a" }]],
    ["path as name", () => ["../../etc/passwd", { kind: "a" }]],
    ["non-string name", () => [Symbol("x"), { kind: "a" }]],
    ["unknown label value", () => ["peephole_t_events_total", { kind: "c" }]],
    [
      "a secret as label value",
      () => [
        "peephole_t_events_total",
        { kind: "ghp_0123456789abcdef0123456789abcdef0123" },
      ],
    ],
    [
      "a path as label value",
      () => ["peephole_t_events_total", { kind: "/var/lib/peephole/jobs" }],
    ],
    [
      "a url as label value",
      () => [
        "peephole_t_events_total",
        { kind: "https://github.com/owner/repo" },
      ],
    ],
    [
      "a job id as label value",
      () => [
        "peephole_t_events_total",
        { kind: "3f2b6c1e-8a44-4d5e-9b0a-0d6a7a0c9e11" },
      ],
    ],
    [
      "a one megabyte label value",
      () => ["peephole_t_events_total", { kind: "a".repeat(1_000_000) }],
    ],
    [
      "a value with a NUL",
      () => ["peephole_t_events_total", { kind: "a\u0000" }],
    ],
    [
      "an extra label",
      () => ["peephole_t_events_total", { kind: "a", user: "u1" }],
    ],
    ["a missing label", () => ["peephole_t_events_total", {}]],
    ["a wrong label name", () => ["peephole_t_events_total", { other: "a" }]],
    [
      "a label on an unlabelled metric",
      () => ["peephole_t_plain_total", { kind: "a" }],
    ],
    ["a non-object label set", () => ["peephole_t_events_total", "a"]],
    ["a null label set", () => ["peephole_t_events_total", null]],
    ["a numeric label value", () => ["peephole_t_events_total", { kind: 1 }]],
    ["an array as label set", () => ["peephole_t_events_total", ["a"]]],
    [
      "a getter that throws",
      () => [
        "peephole_t_events_total",
        Object.defineProperty({}, "kind", {
          enumerable: true,
          get() {
            throw new Error("boom")
          },
        }),
      ],
    ],
    [
      "a proxy that throws on keys",
      () => [
        "peephole_t_events_total",
        new Proxy(
          {},
          {
            ownKeys() {
              throw new Error("boom")
            },
          },
        ),
      ],
    ],
  ]
  it.each(hostile)(
    "rejects %s without throwing and without a new series",
    (_label, args) => {
      const registry = make()
      const baseline = JSON.stringify(registry.snapshot())
      const [name, labels] = args() as [never, never]
      expect(() => {
        expect(registry.inc(name, labels)).toBe(false)
        expect(registry.set(name, labels, 1)).toBe(false)
        expect(registry.unset(name, labels)).toBe(false)
        expect(registry.observe(name, labels, 1)).toBe(false)
      }).not.toThrow()
      expect(JSON.stringify(registry.snapshot())).toBe(baseline)
      expect(registry.seriesCount).toBe(18)
      const rejected = registry.rejected()
      expect(Object.values(rejected).reduce((a, b) => a + b, 0)).toBe(4)
    },
  )
  it("rejects a call to the wrong metric type", () => {
    const registry = make()
    expect(registry.inc("peephole_t_size")).toBe(false)
    expect(registry.set("peephole_t_plain_total", undefined, 1)).toBe(false)
    expect(registry.observe("peephole_t_plain_total", undefined, 1)).toBe(false)
    expect(registry.rejected().wrong_type).toBe(3)
  })
  it("keeps the same exposed series after thousands of hostile and valid calls", () => {
    const registry = make()
    const shapes = family(registry.snapshot(), "peephole_t_events_total")
      .samples.length
    for (let i = 0; i < 3000; i += 1) {
      registry.inc("peephole_t_events_total", { kind: `k${String(i)}` })
      registry.inc("peephole_t_events_total", { kind: i % 2 ? "a" : "b" })
    }
    const snapshot = registry.snapshot()
    expect(family(snapshot, "peephole_t_events_total").samples.length).toBe(
      shapes,
    )
    expect(snapshot.families.map((f) => f.name)).toEqual(
      DEFS.map((d) => d.name),
    )
    expect(registry.seriesCount).toBe(18)
  })
})

describe("snapshots", () => {
  it("are fresh, deeply frozen and detached from the registry", () => {
    const registry = make()
    registry.inc("peephole_t_plain_total")
    const first = registry.snapshot()
    expect(first.schema).toBe(METRICS_SNAPSHOT_SCHEMA)
    expect(Object.isFrozen(first)).toBe(true)
    expect(Object.isFrozen(first.families)).toBe(true)
    expect(Object.isFrozen(first.families[0])).toBe(true)
    expect(Object.isFrozen(first.families[0]?.samples)).toBe(true)
    expect(() => {
      ;(first.families as unknown as unknown[]).push({})
    }).toThrow(TypeError)
    expect(() => {
      ;(
        family(first, "peephole_t_plain_total").samples[0] as { value: number }
      ).value = 99
    }).toThrow(TypeError)
    registry.inc("peephole_t_plain_total", undefined, 5)
    const second = registry.snapshot()
    expect(second).not.toBe(first)
    expect(family(first, "peephole_t_plain_total").samples[0]?.value).toBe(1)
    expect(family(second, "peephole_t_plain_total").samples[0]?.value).toBe(6)
  })
  it("is deterministic: same state, same snapshot, definition order", () => {
    const registry = make()
    registry.set("peephole_t_level", { zone: "y" }, 1)
    registry.set("peephole_t_level", { zone: "x" }, 2)
    expect(JSON.stringify(registry.snapshot())).toBe(
      JSON.stringify(registry.snapshot()),
    )
    expect(
      family(registry.snapshot(), "peephole_t_level").samples.map(
        (s) => s.labels[0],
      ),
    ).toEqual(["x", "y"])
  })
})

describe("combineSnapshots", () => {
  const one = () => make().snapshot()
  const histogramOnly = (name: string) =>
    createMetricsRegistry([
      { name, type: "histogram", help: "H.", buckets: [1] },
    ]).snapshot()
  const gaugeOnly = (name: string) => {
    const registry = createMetricsRegistry([
      { name, type: "gauge", help: "G." },
    ])
    registry.set(name, undefined, 1)
    return registry.snapshot()
  }

  it("joins distinct families", () => {
    const other = createMetricsRegistry([
      { name: "peephole_t_other_total", type: "counter", help: "Other." },
    ]).snapshot()
    const joined = combineSnapshots(one(), other)
    expect(joined.ok && joined.snapshot.families.length).toBe(DEFS.length + 1)
    expect(joined.ok && Object.isFrozen(joined.snapshot)).toBe(true)
  })
  it("refuses the same family name from two sources", () => {
    const snapshot = one()
    expect(combineSnapshots(snapshot, snapshot)).toEqual({
      ok: false,
      reason: "DUPLICATE_FAMILY",
    })
  })
  it("lists every name a family puts on the wire", () => {
    expect(exposedNames({ name: "peephole_x_total", type: "counter" })).toEqual(
      ["peephole_x_total"],
    )
    expect(exposedNames({ name: "peephole_x", type: "gauge" })).toEqual([
      "peephole_x",
    ])
    expect(exposedNames({ name: "peephole_x", type: "histogram" })).toEqual([
      "peephole_x_bucket",
      "peephole_x_sum",
      "peephole_x_count",
    ])
  })
  it.each(["_sum", "_count", "_bucket"])(
    "refuses a histogram and a gauge from two sources whose names meet at %s, in both orders",
    (suffix) => {
      const histogram = histogramOnly("peephole_latency")
      const gauge = gaugeOnly(`peephole_latency${suffix}`)
      const expected = { ok: false, reason: "NAME_COLLISION" }
      expect(combineSnapshots(histogram, gauge)).toEqual(expected)
      expect(combineSnapshots(gauge, histogram)).toEqual(expected)
    },
  )
  it("refuses two histograms whose derived names overlap (x and x_sum are not both histograms, but x_sum_count would collide with x_sum's _count)", () => {
    const outer = histogramOnly("peephole_a")
    const inner = gaugeOnly("peephole_a_count")
    expect(combineSnapshots(outer, inner).ok).toBe(false)
  })
  it("accepts names that merely share a prefix", () => {
    const a = histogramOnly("peephole_latency")
    const b = gaugeOnly("peephole_latency_seconds")
    const c = gaugeOnly("peephole_latencysum")
    expect(combineSnapshots(a, b, c).ok).toBe(true)
  })
  it("never throws on a hostile part and reports it as invalid", () => {
    const hostile = {
      schema: METRICS_SNAPSHOT_SCHEMA,
      get families(): unknown {
        throw new Error("boom")
      },
    } as unknown as MetricsSnapshot
    expect(() => combineSnapshots(one(), hostile)).not.toThrow()
    expect(combineSnapshots(one(), hostile)).toEqual({
      ok: false,
      reason: "INVALID_SNAPSHOT",
    })
  })
})
