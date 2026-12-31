import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"

import { collectorMetricDefinitions } from "../services/observability/collectorMetrics"
import { hostMetricDefinitions } from "../services/observability/hostMetrics"
import { previewLatencyMetricDefinitions } from "../services/observability/previewLatencyMetrics"
import {
  WORKER_METRIC_DEFINITIONS,
  WORKER_DURATION_BUCKETS_SECONDS,
  selfMetricDefinitions,
  httpMetricDefinitions,
} from "../services/observability/metricsCatalogue"
import {
  MAX_OUTPUT_BYTES,
  MAX_SERIES,
  computeSeriesCount,
  createMetricsRegistry,
  type MetricsSnapshot,
} from "../services/observability/metricsRegistry"
import { renderPrometheus } from "../services/observability/prometheusFormat"
import { workerSnapshotToMetrics } from "../services/observability/workerMetricsAdapter"
import { WORKER_LOG_SCHEMA } from "../services/preview-worker/workerLog"
import {
  WORKER_METRICS_DURATION_BUCKETS_MS,
  WORKER_METRICS_SCHEMA,
  createWorkerMetrics,
  type WorkerMetricsSnapshot,
} from "../services/preview-worker/workerMetrics"
import {
  parseExposition,
  type ParsedFamily,
} from "./support/prometheusTextParser"

const event = (fields: Record<string, unknown>) => ({
  schema: WORKER_LOG_SCHEMA,
  correlationId: "job-1",
  ...fields,
})

function feed() {
  const metrics = createWorkerMetrics()
  for (const e of [
    event({ event: "job_started", queueWaitMs: 120, queueWaitKnown: true }),
    event({ event: "job_started", queueWaitMs: 4000, queueWaitKnown: true }),
    event({ event: "job_started", queueWaitKnown: false }),
    event({ event: "cache_recheck", result: "reused" }),
    event({ event: "cache_recheck", result: "miss" }),
    event({ event: "sandbox_allocated", durationMs: 800 }),
    event({
      event: "phase_finished",
      phase: "install",
      outcome: "ok",
      durationMs: 12_000,
    }),
    event({
      event: "phase_finished",
      phase: "build",
      outcome: "failed",
      durationMs: 700,
    }),
    event({
      event: "phase_finished",
      phase: "fetch",
      outcome: "ok",
      durationMs: 40,
    }),
    event({ event: "job_completed", durationMs: 15_000 }),
    event({ event: "job_failed", errorCode: "BUILD_FAILED", durationMs: 700 }),
    event({ event: "job_failed", errorCode: "SOMETHING_NEW", durationMs: 5 }),
    event({ event: "cleanup_finished", outcome: "ok", durationMs: 90 }),
    event({ event: "lease_renewed", renewOutcome: "ok" }),
    event({ event: "lease_renewed", renewOutcome: "lost" }),
    event({
      event: "lease_finished",
      leaseOutcome: "acknowledged",
      durationMs: 31_000,
    }),
  ])
    metrics.record(e)
  return metrics
}

const render = (snapshot: MetricsSnapshot) => {
  const result = renderPrometheus(snapshot)
  if (!result.ok) throw new Error(`render failed: ${result.reason}`)
  return result
}

const sampleValue = (
  families: ParsedFamily[],
  family: string,
  sampleName: string,
  labels: Record<string, string>,
): number | undefined =>
  families
    .find((f) => f.name === family)
    ?.samples.find(
      (s) =>
        s.name === sampleName &&
        Object.keys(labels).length === Object.keys(s.labels).length &&
        Object.entries(labels).every(([k, v]) => s.labels[k] === v),
    )?.value

describe("catalogue", () => {
  it("has the documented number of series and respects the cap", () => {
    const doc = readFileSync("docs/METRICS_DESIGN.md", "utf8")
    const marker =
      /<!-- series-count m1=(\d+) m2=(\d+) m3=(\d+) m4=(\d+) m5=(\d+) m6=(\d+) full-v1=(\d+) cap=(\d+) -->/.exec(
        doc,
      )
    expect(marker).not.toBeNull()
    const [, m1, m2, m3, m4, m5, m6, full, cap] = (marker ?? []).map(Number)
    // M1 was the 151 series of the aggregator as it was; M6 adds job duration (2 x 18) and lease recovery (1)
    expect(computeSeriesCount(WORKER_METRIC_DEFINITIONS)).toBe(151 + 37)
    expect(computeSeriesCount(WORKER_METRIC_DEFINITIONS)).toBe((m1 ?? 0) + 37)
    // M2 adds the module's own four series (three counters and build_info)
    expect(
      computeSeriesCount([
        ...selfMetricDefinitions("0.3.1"),
        ...WORKER_METRIC_DEFINITIONS,
      ]),
    ).toBe(155 + 37)
    expect(m2).toBe(155)
    // M3 adds the HTTP and admission series (198)
    expect(
      computeSeriesCount([
        ...selfMetricDefinitions("0.3.1"),
        ...httpMetricDefinitions(),
        ...WORKER_METRIC_DEFINITIONS,
      ]),
    ).toBe(353 + 37)
    expect(m3).toBe(353)
    // M4 added 70 series (shared state, process, worker loops, the readiness mirror, the freshness of
    // its three collectors); M5 adds the freshness of the two host collectors (12) and 36 host and
    // maintenance series, so the catalogue the code builds now is the M5 one. m4 is the recorded history.
    expect(m4).toBe(423)
    expect(computeSeriesCount(collectorMetricDefinitions())).toBe(70 + 12)
    expect(computeSeriesCount(hostMetricDefinitions())).toBe(36)
    expect(m5).toBe((m4 ?? 0) + 12 + 36)
    expect(
      computeSeriesCount([
        ...selfMetricDefinitions("0.3.1"),
        ...httpMetricDefinitions(),
        ...collectorMetricDefinitions(),
        ...hostMetricDefinitions(),
        ...WORKER_METRIC_DEFINITIONS,
      ]),
    ).toBe(471 + 37)
    expect(m5).toBe(471)
    // M6 (as implemented): job duration 36 + lease recovery 1 + end-to-end latency 54 = 91 more
    expect(
      computeSeriesCount([
        ...selfMetricDefinitions("0.3.1"),
        ...httpMetricDefinitions(),
        ...collectorMetricDefinitions(),
        ...hostMetricDefinitions(),
        ...previewLatencyMetricDefinitions(),
        ...WORKER_METRIC_DEFINITIONS,
      ]),
    ).toBe(562)
    expect(m6).toBe(562)
    expect(computeSeriesCount(previewLatencyMetricDefinitions())).toBe(54)
    expect(cap).toBe(MAX_SERIES)
    expect(full).toBeLessThanOrEqual(MAX_SERIES)
    expect(full).toBeGreaterThanOrEqual(m1 as number)
  })
  it("builds a registry and a cap one series lower refuses it", () => {
    expect(createMetricsRegistry(WORKER_METRIC_DEFINITIONS).seriesCount).toBe(
      188,
    )
    expect(() =>
      createMetricsRegistry(WORKER_METRIC_DEFINITIONS, { maxSeries: 187 }),
    ).toThrow("METRICS_DEFINITION_SERIES_CAP")
  })
  it("pins the aggregator's bounds and their conversion to seconds", () => {
    expect(WORKER_METRICS_DURATION_BUCKETS_MS).toEqual([
      5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000,
      120000, 300000,
    ])
    expect(WORKER_DURATION_BUCKETS_SECONDS).toEqual([
      0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300,
    ])
  })
})

describe("worker snapshot -> exposition", () => {
  it("maps every counter and histogram exactly, in seconds", () => {
    const metrics = feed()
    const snapshot = metrics.snapshot()
    const result = render(workerSnapshotToMetrics(snapshot))
    const families = parseExposition(result.text)
    expect(families).toHaveLength(WORKER_METRIC_DEFINITIONS.length)
    expect(result.series).toBe(188)

    const value = (family: string, labels: Record<string, string> = {}) =>
      sampleValue(families, family, family, labels)
    expect(value("peephole_worker_jobs_started_total")).toBe(3)
    expect(value("peephole_worker_queue_wait_unknown_total")).toBe(1)
    expect(value("peephole_worker_jobs_total", { outcome: "ok" })).toBe(1)
    expect(value("peephole_worker_jobs_total", { outcome: "failed" })).toBe(2)
    expect(
      value("peephole_worker_job_errors_total", { code: "BUILD_FAILED" }),
    ).toBe(1)
    expect(value("peephole_worker_job_errors_total", { code: "UNKNOWN" })).toBe(
      1,
    )
    expect(
      value("peephole_worker_job_errors_total", { code: "FETCH_FAILED" }),
    ).toBe(0)
    expect(value("peephole_worker_cleanup_total", { outcome: "ok" })).toBe(1)
    expect(
      value("peephole_worker_lease_total", { outcome: "acknowledged" }),
    ).toBe(1)
    expect(
      value("peephole_worker_lease_renew_total", { outcome: "lost" }),
    ).toBe(1)
    expect(
      value("peephole_worker_cache_recheck_total", { result: "reused" }),
    ).toBe(1)

    // install took 12 s: 12 s <= 30 s bound, so it is first counted at le="30"
    const install = (le: string) =>
      sampleValue(
        families,
        "peephole_worker_phase_duration_seconds",
        "peephole_worker_phase_duration_seconds_bucket",
        { phase: "install", le },
      )
    expect(install("10")).toBe(0)
    expect(install("30")).toBe(1)
    expect(install("+Inf")).toBe(1)
    expect(
      sampleValue(
        families,
        "peephole_worker_phase_duration_seconds",
        "peephole_worker_phase_duration_seconds_sum",
        { phase: "install" },
      ),
    ).toBe(12)
    // queue wait: 120 ms and 4000 ms -> 0.12 s and 4 s; sum 4.12 s (milliseconds converted once)
    expect(
      sampleValue(
        families,
        "peephole_worker_queue_wait_seconds",
        "peephole_worker_queue_wait_seconds_sum",
        {},
      ),
    ).toBeCloseTo(4.12, 9)
    expect(
      sampleValue(
        families,
        "peephole_worker_queue_wait_seconds",
        "peephole_worker_queue_wait_seconds_count",
        {},
      ),
    ).toBe(2)
    expect(
      sampleValue(
        families,
        "peephole_worker_queue_wait_seconds",
        "peephole_worker_queue_wait_seconds_bucket",
        { le: "0.25" },
      ),
    ).toBe(1)
    expect(
      sampleValue(
        families,
        "peephole_worker_queue_wait_seconds",
        "peephole_worker_queue_wait_seconds_bucket",
        { le: "5" },
      ),
    ).toBe(2)
    expect(
      sampleValue(
        families,
        "peephole_worker_lease_duration_seconds",
        "peephole_worker_lease_duration_seconds_sum",
        {},
      ),
    ).toBe(31)
    expect(result.text).toContain(
      'peephole_worker_sandbox_allocation_seconds_bucket{le="0.005"} 0',
    )
    expect(result.text).toContain('le="300"')
  })
  it("exposes zero activity as real zeros, with every family declared", () => {
    const families = parseExposition(
      render(workerSnapshotToMetrics(createWorkerMetrics().snapshot())).text,
    )
    expect(families).toHaveLength(14)
    expect(
      sampleValue(
        families,
        "peephole_worker_jobs_started_total",
        "peephole_worker_jobs_started_total",
        {},
      ),
    ).toBe(0)
    expect(
      sampleValue(
        families,
        "peephole_worker_phase_duration_seconds",
        "peephole_worker_phase_duration_seconds_count",
        { phase: "build" },
      ),
    ).toBe(0)
  })
  it("preserves the aggregator: it neither mutates nor freezes the snapshot, and the aggregator keeps its own semantics", () => {
    const metrics = feed()
    const snapshot = metrics.snapshot()
    const before = JSON.stringify(snapshot)
    workerSnapshotToMetrics(snapshot)
    workerSnapshotToMetrics(snapshot)
    expect(JSON.stringify(snapshot)).toBe(before)
    expect(Object.isFrozen(snapshot)).toBe(false)
    expect(Object.isFrozen(snapshot.counters)).toBe(false)
    // the aggregator is unchanged: still the same schema, bounds and series
    expect(snapshot.schema).toBe(WORKER_METRICS_SCHEMA)
    expect(snapshot.durationBucketsMs).toEqual([
      ...WORKER_METRICS_DURATION_BUCKETS_MS,
    ])
    expect(JSON.stringify(metrics.snapshot())).toBe(before)
    // and the exposition follows later events
    metrics.record(event({ event: "job_started", queueWaitKnown: false }))
    const text = render(workerSnapshotToMetrics(metrics.snapshot())).text
    expect(text).toContain("peephole_worker_jobs_started_total 4\n")
  })
  it("returns a fresh, deeply frozen snapshot every time", () => {
    const snapshot = createWorkerMetrics().snapshot()
    const a = workerSnapshotToMetrics(snapshot)
    const b = workerSnapshotToMetrics(snapshot)
    expect(a).not.toBe(b)
    expect(Object.isFrozen(a)).toBe(true)
    expect(Object.isFrozen(a.families[0]?.samples)).toBe(true)
    expect(JSON.stringify(a)).toBe(JSON.stringify(b))
  })
})

describe("invalid input is unknown, never zero", () => {
  const good = (): WorkerMetricsSnapshot =>
    JSON.parse(JSON.stringify(feed().snapshot())) as WorkerMetricsSnapshot
  const familiesOf = (input: unknown) =>
    parseExposition(render(workerSnapshotToMetrics(input)).text)
  const samplesOf = (families: ParsedFamily[], name: string) =>
    families.find((f) => f.name === name)?.samples.length

  it.each([
    ["null", null],
    ["undefined", undefined],
    ["a number", 7],
    ["a string", "snapshot"],
    ["an array", []],
    ["an empty object", {}],
  ])("%s yields every family declared and no sample", (_label, input) => {
    const families = familiesOf(input)
    expect(families).toHaveLength(14)
    expect(families.every((f) => f.samples.length === 0)).toBe(true)
  })
  it("a wrong schema or wrong bounds yield no samples at all", () => {
    const schema = { ...good(), schema: "peephole.worker-metrics.v2" }
    const bounds = { ...good(), durationBucketsMs: [1, 2, 3] }
    const shifted = {
      ...good(),
      durationBucketsMs: [...WORKER_METRICS_DURATION_BUCKETS_MS].map((b, i) =>
        i === 3 ? b + 1 : b,
      ),
    }
    for (const input of [schema, bounds, shifted])
      expect(familiesOf(input).every((f) => f.samples.length === 0)).toBe(true)
  })
  it.each([
    [
      "a negative counter",
      (s: WorkerMetricsSnapshot) => {
        s.counters.jobs_started_total = -1
      },
      "peephole_worker_jobs_started_total",
    ],
    [
      "a NaN counter",
      (s: WorkerMetricsSnapshot) => {
        s.counters.jobs_started_total = Number.NaN
      },
      "peephole_worker_jobs_started_total",
    ],
    [
      "a fractional counter",
      (s: WorkerMetricsSnapshot) => {
        s.counters.lease_total.released = 0.5
      },
      "peephole_worker_lease_total",
    ],
    [
      "a string counter",
      (s: WorkerMetricsSnapshot) => {
        ;(s.counters.jobs_total as unknown as Record<string, unknown>).ok = "1"
      },
      "peephole_worker_jobs_total",
    ],
    [
      "a missing label value",
      (s: WorkerMetricsSnapshot) => {
        delete (
          s.counters.job_errors_total as unknown as Record<string, unknown>
        ).UNKNOWN
      },
      "peephole_worker_job_errors_total",
    ],
    [
      "a counter group that is not an object",
      (s: WorkerMetricsSnapshot) => {
        ;(s.counters as unknown as Record<string, unknown>).cleanup_total = 5
      },
      "peephole_worker_cleanup_total",
    ],
    [
      "a histogram with a wrong bucket count",
      (s: WorkerMetricsSnapshot) => {
        s.histograms.queue_wait_ms.bucketCounts.pop()
      },
      "peephole_worker_queue_wait_seconds",
    ],
    [
      "a histogram whose buckets do not add up",
      (s: WorkerMetricsSnapshot) => {
        s.histograms.lease_duration_ms.count += 1
      },
      "peephole_worker_lease_duration_seconds",
    ],
    [
      "a histogram with a negative sum",
      (s: WorkerMetricsSnapshot) => {
        s.histograms.sandbox_allocation_ms.sumMs = -1
      },
      "peephole_worker_sandbox_allocation_seconds",
    ],
    [
      "a histogram with an infinite sum",
      (s: WorkerMetricsSnapshot) => {
        s.histograms.sandbox_allocation_ms.sumMs = Infinity
      },
      "peephole_worker_sandbox_allocation_seconds",
    ],
    [
      "one invalid phase histogram",
      (s: WorkerMetricsSnapshot) => {
        s.histograms.phase_duration_ms.build.count = -1
      },
      "peephole_worker_phase_duration_seconds",
    ],
  ])("%s empties only the affected family", (_label, damage, affected) => {
    const snapshot = good()
    damage(snapshot)
    const families = familiesOf(snapshot)
    expect(samplesOf(families, affected)).toBe(0)
    const others = families.filter((f) => f.name !== affected)
    expect(others.every((f) => (f.samples.length ?? 0) > 0)).toBe(true)
  })
  it("never throws on hostile input objects", () => {
    const throwing = {
      schema: WORKER_METRICS_SCHEMA,
      durationBucketsMs: [...WORKER_METRICS_DURATION_BUCKETS_MS],
      get counters(): unknown {
        throw new Error("boom")
      },
      histograms: {},
    }
    const proxy = new Proxy(
      {},
      {
        get() {
          throw new Error("boom")
        },
      },
    )
    for (const input of [throwing, proxy]) {
      expect(() => workerSnapshotToMetrics(input)).not.toThrow()
      expect(familiesOf(input).every((f) => f.samples.length === 0)).toBe(true)
    }
  })
})

describe("hostile and sensitive input never reaches the exposition", () => {
  const SECRETS = [
    "ghp_0123456789abcdef0123456789abcdef0123",
    "/var/lib/peephole/jobs/3f2b6c1e",
    "https://github.com/owner/private-repo",
    "3f2b6c1e-8a44-4d5e-9b0a-0d6a7a0c9e11",
    "owner/private-repo",
    "user@example.com",
    "postgres://user:pass@127.0.0.1:5434/db",
  ]
  const baseline = render(workerSnapshotToMetrics(feed().snapshot())).text

  it("extra keys in the snapshot are ignored", () => {
    const snapshot = JSON.parse(
      JSON.stringify(feed().snapshot()),
    ) as WorkerMetricsSnapshot
    const loose = (value: unknown) => value as Record<string, unknown>
    for (const secret of SECRETS) {
      loose(snapshot.counters.job_errors_total)[secret] = 5
      loose(snapshot.counters.jobs_total)[secret] = 5
      loose(snapshot.counters)[secret] = 7
      loose(snapshot.histograms.phase_duration_ms)[secret] =
        snapshot.histograms.phase_duration_ms.fetch
      loose(snapshot.histograms)[secret] = snapshot.histograms.queue_wait_ms
      loose(snapshot)[secret] = secret
    }
    const text = render(workerSnapshotToMetrics(snapshot)).text
    expect(text).toBe(baseline)
    for (const secret of SECRETS) expect(text).not.toContain(secret)
  })
  it("hostile worker events never become series or text (the aggregator's own guarantee still holds through the adapter)", () => {
    const metrics = feed()
    for (const secret of SECRETS) {
      metrics.record(
        event({ event: "job_failed", errorCode: secret, durationMs: 1 }),
      )
      metrics.record(
        event({
          event: "phase_finished",
          phase: secret,
          outcome: "ok",
          durationMs: 1,
        }),
      )
      metrics.record(
        event({ event: "lease_finished", leaseOutcome: secret, durationMs: 1 }),
      )
      metrics.record(event({ event: secret }))
      metrics.record({
        schema: WORKER_LOG_SCHEMA,
        event: "job_started",
        correlationId: secret,
        queueWaitKnown: false,
      })
    }
    const text = render(workerSnapshotToMetrics(metrics.snapshot())).text
    for (const secret of SECRETS) expect(text).not.toContain(secret)
    const families = parseExposition(text)
    expect(families).toHaveLength(14)
    const lines = text.split("\n").filter((l) => l !== "" && !l.startsWith("#"))
    expect(lines).toHaveLength(188)
  })
  it("every label value and metric name in the output is from the catalogue", () => {
    const allowedValues = new Set(
      WORKER_METRIC_DEFINITIONS.flatMap((d) =>
        (d.labels ?? []).flatMap((l) => [...l.values]),
      ),
    )
    for (const family of parseExposition(baseline))
      for (const sample of family.samples)
        for (const [key, value] of Object.entries(sample.labels))
          if (key !== "le") expect(allowedValues.has(value)).toBe(true)
  })
})

describe("size", () => {
  it("the worst case of the M1 catalogue fits well inside the output cap", () => {
    const snapshot = JSON.parse(
      JSON.stringify(createWorkerMetrics().snapshot()),
    ) as WorkerMetricsSnapshot
    const big = Number.MAX_SAFE_INTEGER
    const counters = snapshot.counters as unknown as Record<
      string,
      number | Record<string, number>
    >
    for (const key of Object.keys(counters)) {
      const group = counters[key]
      if (typeof group === "number") counters[key] = big
      else if (group !== undefined)
        for (const inner of Object.keys(group)) group[inner] = big
    }
    const fill = (h: WorkerMetricsSnapshot["histograms"]["queue_wait_ms"]) => {
      // bucket counts that add up exactly to a large count
      h.bucketCounts = h.bucketCounts.map(() => 500_000_000_000)
      h.count = h.bucketCounts.reduce((a, b) => a + b, 0)
      h.sumMs = Number.MAX_VALUE
    }
    for (const h of Object.values(snapshot.histograms.phase_duration_ms))
      fill(h)
    fill(snapshot.histograms.sandbox_allocation_ms)
    fill(snapshot.histograms.queue_wait_ms)
    fill(snapshot.histograms.lease_duration_ms)
    const result = render(workerSnapshotToMetrics(snapshot))
    expect(result.series).toBe(188)
    expect(parseExposition(result.text)).toHaveLength(14)
    expect(result.bytes).toBeLessThan(MAX_OUTPUT_BYTES * 0.75)
  })
})
