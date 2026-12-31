import { describe, expect, it } from "vitest"

import {
  MAX_OUTPUT_BYTES,
  createMetricsRegistry,
  type MetricDefinition,
  type MetricFamilySnapshot,
  type MetricsSnapshot,
} from "../services/observability/metricsRegistry"
import { renderPrometheus } from "../services/observability/prometheusFormat"
import { parseExposition } from "./support/prometheusTextParser"

const DEFS: readonly MetricDefinition[] = [
  {
    name: "peephole_t_events_total",
    type: "counter",
    help: "Test counter.",
    labels: [{ name: "kind", values: ["a", "b"] }],
  },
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
    labels: [{ name: "op", values: ["read"] }],
    buckets: [0.1, 1, 10],
  },
  {
    name: "peephole_t_wait_seconds",
    type: "histogram",
    help: "Unlabelled histogram.",
    buckets: [0.005, 2.5],
  },
]

function populated() {
  const registry = createMetricsRegistry(DEFS)
  registry.inc("peephole_t_events_total", { kind: "a" }, 3)
  registry.set("peephole_t_level", { zone: "y" }, -1.5)
  for (const value of [0.05, 0.1, 0.7, 12]) {
    registry.observe("peephole_t_latency_seconds", { op: "read" }, value)
  }
  registry.observe("peephole_t_wait_seconds", undefined, 0.005)
  registry.observe("peephole_t_wait_seconds", undefined, 3)
  return registry
}

const render = (
  snapshot: MetricsSnapshot,
  options?: Parameters<typeof renderPrometheus>[1],
) => renderPrometheus(snapshot, options)

describe("exposition text", () => {
  it("matches the expected golden output", () => {
    const result = render(populated().snapshot())
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.text).toBe(
      [
        "# HELP peephole_t_events_total Test counter.",
        "# TYPE peephole_t_events_total counter",
        'peephole_t_events_total{kind="a"} 3',
        'peephole_t_events_total{kind="b"} 0',
        "# HELP peephole_t_level Test gauge.",
        "# TYPE peephole_t_level gauge",
        'peephole_t_level{zone="y"} -1.5',
        "# HELP peephole_t_size Plain gauge.",
        "# TYPE peephole_t_size gauge",
        "# HELP peephole_t_latency_seconds Test histogram.",
        "# TYPE peephole_t_latency_seconds histogram",
        'peephole_t_latency_seconds_bucket{op="read",le="0.1"} 2',
        'peephole_t_latency_seconds_bucket{op="read",le="1"} 3',
        'peephole_t_latency_seconds_bucket{op="read",le="10"} 3',
        'peephole_t_latency_seconds_bucket{op="read",le="+Inf"} 4',
        'peephole_t_latency_seconds_sum{op="read"} 12.85',
        'peephole_t_latency_seconds_count{op="read"} 4',
        "# HELP peephole_t_wait_seconds Unlabelled histogram.",
        "# TYPE peephole_t_wait_seconds histogram",
        'peephole_t_wait_seconds_bucket{le="0.005"} 1',
        'peephole_t_wait_seconds_bucket{le="2.5"} 1',
        'peephole_t_wait_seconds_bucket{le="+Inf"} 2',
        "peephole_t_wait_seconds_sum 3.005",
        "peephole_t_wait_seconds_count 2",
        "",
      ].join("\n"),
    )
    expect(result.bytes).toBe(result.text.length)
    // 2 counters + 1 gauge + (3 bounds + Inf + sum + count) + (2 bounds + Inf + sum + count)
    expect(result.series).toBe(2 + 1 + 6 + 5)
  })
  it("declares a family with an unknown gauge but omits the sample (unknown is not zero)", () => {
    const parsed = parseExposition(
      (render(populated().snapshot()) as { text: string }).text,
    )
    const size = parsed.find((f) => f.name === "peephole_t_size")
    expect(size).toEqual({
      name: "peephole_t_size",
      help: "Plain gauge.",
      type: "gauge",
      samples: [],
    })
    expect(
      parsed.find((f) => f.name === "peephole_t_level")?.samples,
    ).toHaveLength(1)
  })
  it("round-trips through the strict parser with cumulative buckets and +Inf == count", () => {
    const parsed = parseExposition(
      (render(populated().snapshot()) as { text: string }).text,
    )
    const latency = parsed.find((f) => f.name === "peephole_t_latency_seconds")
    const buckets = latency?.samples
      .filter((s) => s.name.endsWith("_bucket"))
      .map((s) => s.value)
    expect(buckets).toEqual([2, 3, 3, 4])
    const count = latency?.samples.find((s) => s.name.endsWith("_count"))?.value
    expect(buckets?.[buckets.length - 1]).toBe(count)
  })
  it("is deterministic and renders an empty snapshot as an empty body", () => {
    const registry = populated()
    expect(render(registry.snapshot())).toEqual(render(registry.snapshot()))
    const empty = createMetricsRegistry([]).snapshot()
    expect(render(empty)).toEqual({ ok: true, text: "", bytes: 0, series: 0 })
  })
  it("prints numbers without NaN or Infinity and -0 as 0", () => {
    const registry = createMetricsRegistry(DEFS)
    registry.set("peephole_t_size", undefined, -0)
    const text = (render(registry.snapshot()) as { text: string }).text
    expect(text).toContain("peephole_t_size 0\n")
    expect(text).not.toMatch(/NaN|Infinity|[^+]Inf\b/)
  })
})

describe("the size and series limits never produce a partial exposition", () => {
  const snapshot = populated().snapshot()
  const full = render(snapshot) as {
    ok: true
    text: string
    bytes: number
    series: number
  }

  it("accepts exactly the limit and refuses one byte less, with no text at all", () => {
    expect(render(snapshot, { maxBytes: full.bytes }).ok).toBe(true)
    const refused = render(snapshot, { maxBytes: full.bytes - 1 })
    expect(refused).toEqual({ ok: false, reason: "OUTPUT_TOO_LARGE" })
    expect("text" in refused).toBe(false)
  })
  it.each([0, 1, 40, Math.floor(full.bytes / 2)])(
    "refuses a %i byte limit completely",
    (maxBytes) => {
      const result = render(snapshot, { maxBytes })
      expect(result).toEqual({ ok: false, reason: "OUTPUT_TOO_LARGE" })
    },
  )
  it("accepts exactly the series cap and refuses one series less", () => {
    expect(render(snapshot, { maxSeries: full.series }).ok).toBe(true)
    expect(render(snapshot, { maxSeries: full.series - 1 })).toEqual({
      ok: false,
      reason: "TOO_MANY_SERIES",
    })
  })
  it("rejects invalid limits", () => {
    for (const options of [
      { maxBytes: -1 },
      { maxBytes: 1.5 },
      { maxSeries: Number.NaN },
      { maxBytes: Infinity },
    ])
      expect(render(snapshot, options)).toEqual({
        ok: false,
        reason: "INTERNAL",
      })
  })
  it("has a default byte cap of 96 KiB", () => {
    expect(MAX_OUTPUT_BYTES).toBe(96 * 1024)
  })
})

describe("the formatter does not trust its input", () => {
  const family: MetricFamilySnapshot = {
    name: "peephole_t_events_total",
    type: "counter",
    help: "Test counter.",
    labelNames: ["kind"],
    samples: [{ labels: ["a"], value: 1 }],
  }
  const wrap = (...families: unknown[]): MetricsSnapshot =>
    ({
      schema: "peephole.metrics-snapshot.v1",
      families,
    }) as unknown as MetricsSnapshot
  const patched = (patch: Record<string, unknown>) =>
    wrap({ ...family, ...patch })
  const invalid = { ok: false, reason: "INVALID_SNAPSHOT" }

  it("accepts the base case", () => {
    expect(render(wrap(family)).ok).toBe(true)
  })
  it.each([
    ["a name outside the namespace", patched({ name: "events_total" })],
    ["a name with a space", patched({ name: "peephole_a b" })],
    ["help with a newline", patched({ help: "x\ny" })],
    [
      "help that injects a comment line",
      patched({ help: "x\n# TYPE peephole_evil counter" }),
    ],
    ["an unknown type", patched({ type: "summary" })],
    [
      "a label value with a quote",
      patched({ samples: [{ labels: ['a"b'], value: 1 }] }),
    ],
    [
      "a label value with a newline",
      patched({ samples: [{ labels: ["a\nb"], value: 1 }] }),
    ],
    [
      "a label value with a backslash",
      patched({ samples: [{ labels: ["a\\b"], value: 1 }] }),
    ],
    [
      "a label value with a space",
      patched({ samples: [{ labels: ["a b"], value: 1 }] }),
    ],
    [
      "a label value that is a path",
      patched({ samples: [{ labels: ["/var/lib/peephole"], value: 1 }] }),
    ],
    [
      "a label value with a URL",
      patched({ samples: [{ labels: ["https://x/y"], value: 1 }] }),
    ],
    [
      "a non-ASCII label value",
      patched({ samples: [{ labels: ["é"], value: 1 }] }),
    ],
    [
      "a long label value",
      patched({ samples: [{ labels: ["a".repeat(41)], value: 1 }] }),
    ],
    [
      "an empty label value",
      patched({ samples: [{ labels: [""], value: 1 }] }),
    ],
    ["a label name le", patched({ labelNames: ["le"] })],
    ["a bad label name", patched({ labelNames: ["Kind"] })],
    [
      "a duplicate label name",
      patched({
        labelNames: ["kind", "kind"],
        samples: [{ labels: ["a", "b"], value: 1 }],
      }),
    ],
    [
      "a wrong label count",
      patched({ samples: [{ labels: ["a", "b"], value: 1 }] }),
    ],
    [
      "a duplicate label set",
      patched({
        samples: [
          { labels: ["a"], value: 1 },
          { labels: ["a"], value: 2 },
        ],
      }),
    ],
    [
      "a NaN value",
      patched({ samples: [{ labels: ["a"], value: Number.NaN }] }),
    ],
    [
      "an infinite value",
      patched({ samples: [{ labels: ["a"], value: Infinity }] }),
    ],
    ["a string value", patched({ samples: [{ labels: ["a"], value: "1" }] })],
    ["a missing value", patched({ samples: [{ labels: ["a"] }] })],
    [
      "a negative counter",
      patched({ samples: [{ labels: ["a"], value: -1 }] }),
    ],
    ["buckets on a counter", patched({ buckets: [1] })],
    ["samples that are not an array", patched({ samples: "x" })],
    ["a null sample", patched({ samples: [null] })],
    ["a duplicate family", wrap(family, family)],
    ["a null family", wrap(null)],
    [
      "families that are not an array",
      { schema: "x", families: "no" } as unknown as MetricsSnapshot,
    ],
    ["a null snapshot", null as unknown as MetricsSnapshot],
  ])("fails the whole render on %s", (_label, snapshot) => {
    expect(render(snapshot)).toEqual(invalid)
  })

  describe("histograms", () => {
    const histogram = (
      patch: Record<string, unknown>,
      sample: Record<string, unknown> = {},
    ) =>
      wrap({
        name: "peephole_t_h_seconds",
        type: "histogram",
        help: "H.",
        labelNames: [],
        buckets: [1, 2],
        samples: [
          {
            labels: [],
            bucketCounts: [1, 1, 1],
            count: 3,
            sum: 4.5,
            ...sample,
          },
        ],
        ...patch,
      })
    it("accepts a consistent histogram", () => {
      expect(render(histogram({})).ok).toBe(true)
    })
    it.each([
      ["counts that do not add up to the count", histogram({}, { count: 4 })],
      ["a wrong number of buckets", histogram({}, { bucketCounts: [1, 1] })],
      [
        "a negative bucket",
        histogram({}, { bucketCounts: [-1, 2, 2], count: 3 }),
      ],
      [
        "a fractional bucket",
        histogram({}, { bucketCounts: [0.5, 1.5, 1], count: 3 }),
      ],
      ["a negative sum", histogram({}, { sum: -1 })],
      ["a NaN sum", histogram({}, { sum: Number.NaN })],
      ["bounds that are not increasing", histogram({ buckets: [2, 1] })],
      ["a zero bound", histogram({ buckets: [0, 1] })],
      ["no bounds", histogram({ buckets: [] })],
      ["missing bounds", histogram({ buckets: undefined })],
      [
        "an unsafe integer count",
        histogram(
          {},
          {
            bucketCounts: [Number.MAX_SAFE_INTEGER, 1, 0],
            count: Number.MAX_SAFE_INTEGER + 1,
          },
        ),
      ],
    ])("fails on %s", (_label, snapshot) => {
      expect(render(snapshot)).toEqual(invalid)
    })
  })

  it("never throws, even for hostile objects", () => {
    const throwing = {
      schema: "peephole.metrics-snapshot.v1",
      get families(): unknown {
        throw new Error("boom")
      },
    } as unknown as MetricsSnapshot
    const proxy = new Proxy(
      {},
      {
        get() {
          throw new Error("boom")
        },
      },
    ) as unknown as MetricsSnapshot
    expect(() => render(throwing)).not.toThrow()
    expect(render(throwing).ok).toBe(false)
    expect(render(proxy).ok).toBe(false)
  })
})

describe("the output boundary of the generic formatter", () => {
  const good = (): MetricFamilySnapshot => ({
    name: "peephole_t_events_total",
    type: "counter",
    help: "Test counter.",
    labelNames: [],
    samples: [{ labels: [], value: 1 }],
  })
  const invalid = { ok: false, reason: "INVALID_SNAPSHOT" }

  it("requires the snapshot schema", () => {
    const withSchema = (schema: unknown) =>
      ({ schema, families: [good()] }) as unknown as MetricsSnapshot
    expect(render(withSchema("peephole.metrics-snapshot.v1")).ok).toBe(true)
    for (const schema of [
      "something-else",
      "peephole.metrics-snapshot.v2",
      "",
      undefined,
      null,
      1,
    ])
      expect(render(withSchema(schema))).toEqual(invalid)
    expect(
      render({ families: [good()] } as unknown as MetricsSnapshot),
    ).toEqual(invalid)
  })
  it("refuses a histogram and a gauge that meet at a derived name, in either order", () => {
    const histogram: MetricFamilySnapshot = {
      name: "peephole_latency",
      type: "histogram",
      help: "H.",
      labelNames: [],
      buckets: [1],
      samples: [{ labels: [], bucketCounts: [1, 0], count: 1, sum: 0.5 }],
    }
    for (const suffix of ["_sum", "_count", "_bucket"]) {
      const gauge: MetricFamilySnapshot = {
        name: `peephole_latency${suffix}`,
        type: "gauge",
        help: "G.",
        labelNames: [],
        samples: [{ labels: [], value: 1 }],
      }
      const snapshot = (...families: MetricFamilySnapshot[]) =>
        ({
          schema: "peephole.metrics-snapshot.v1",
          families,
        }) as MetricsSnapshot
      expect(render(snapshot(histogram, gauge))).toEqual(invalid)
      expect(render(snapshot(gauge, histogram))).toEqual(invalid)
    }
  })
  it("stays general: a well-formed family that no catalogue knows is still rendered (the trusted renderer is the product boundary)", () => {
    const result = render({
      schema: "peephole.metrics-snapshot.v1",
      families: [
        {
          name: "peephole_whatever_total",
          type: "counter",
          help: "Anything well formed.",
          labelNames: ["code"],
          samples: [{ labels: ["NEW_CODE"], value: 1 }],
        },
      ],
    } as MetricsSnapshot)
    expect(result.ok).toBe(true)
  })
})

describe("the strict test parser is not vacuous", () => {
  it.each([
    [
      "no final newline",
      "# HELP peephole_a x\n# TYPE peephole_a gauge\npeephole_a 1",
    ],
    ["an empty line", "# HELP peephole_a x\n\n# TYPE peephole_a gauge\n"],
    [
      "a sample before TYPE",
      "# HELP peephole_a x\npeephole_a 1\n# TYPE peephole_a gauge\n",
    ],
    [
      "a foreign sample",
      "# HELP peephole_a x\n# TYPE peephole_a gauge\npeephole_b 1\n",
    ],
    [
      "a non-finite value",
      "# HELP peephole_a x\n# TYPE peephole_a gauge\npeephole_a NaN\n",
    ],
    [
      "a duplicate series",
      "# HELP peephole_a x\n# TYPE peephole_a gauge\npeephole_a 1\npeephole_a 2\n",
    ],
    [
      "a negative counter",
      "# HELP peephole_a_total x\n# TYPE peephole_a_total counter\npeephole_a_total -1\n",
    ],
    [
      "a trailing comma",
      '# HELP peephole_a x\n# TYPE peephole_a gauge\npeephole_a{k="v",} 1\n',
    ],
    [
      "a duplicate family",
      "# HELP peephole_a x\n# TYPE peephole_a gauge\n# HELP peephole_a x\n# TYPE peephole_a gauge\n",
    ],
    ["a stray comment", "# nope\n"],
    ["non-ASCII text", "# HELP peephole_a é\n# TYPE peephole_a gauge\n"],
    [
      "a histogram that is not cumulative",
      '# HELP peephole_h x\n# TYPE peephole_h histogram\npeephole_h_bucket{le="1"} 2\npeephole_h_bucket{le="2"} 1\npeephole_h_bucket{le="+Inf"} 2\npeephole_h_sum 1\npeephole_h_count 2\n',
    ],
    [
      "a histogram whose +Inf differs from the count",
      '# HELP peephole_h x\n# TYPE peephole_h histogram\npeephole_h_bucket{le="1"} 1\npeephole_h_bucket{le="+Inf"} 2\npeephole_h_sum 1\npeephole_h_count 3\n',
    ],
    [
      "a histogram without +Inf",
      '# HELP peephole_h x\n# TYPE peephole_h histogram\npeephole_h_bucket{le="1"} 1\npeephole_h_sum 1\npeephole_h_count 1\n',
    ],
  ])("rejects %s", (_label, text) => {
    expect(() => parseExposition(text)).toThrow()
  })
})
