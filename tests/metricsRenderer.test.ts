import { describe, expect, it } from "vitest"

import { WORKER_METRIC_DEFINITIONS } from "../services/observability/metricsCatalogue"
import { createMetricsRenderer } from "../services/observability/metricsRenderer"
import {
  METRICS_SNAPSHOT_SCHEMA,
  combineSnapshots,
  createMetricsRegistry,
  type MetricDefinition,
  type MetricFamilySnapshot,
  type MetricsSnapshot,
} from "../services/observability/metricsRegistry"
import { renderPrometheus } from "../services/observability/prometheusFormat"
import { workerSnapshotToMetrics } from "../services/observability/workerMetricsAdapter"
import { createWorkerMetrics } from "../services/preview-worker/workerMetrics"
import { WORKER_LOG_SCHEMA } from "../services/preview-worker/workerLog"
import { parseExposition } from "./support/prometheusTextParser"

const renderer = createMetricsRenderer(WORKER_METRIC_DEFINITIONS)

function activeSnapshot(): MetricsSnapshot {
  const metrics = createWorkerMetrics()
  metrics.record({
    schema: WORKER_LOG_SCHEMA,
    event: "job_started",
    correlationId: "j",
    queueWaitMs: 5,
    queueWaitKnown: true,
  })
  metrics.record({
    schema: WORKER_LOG_SCHEMA,
    event: "job_failed",
    correlationId: "j",
    errorCode: "BUILD_FAILED",
    durationMs: 9,
  })
  return workerSnapshotToMetrics(metrics.snapshot())
}

/** A mutable plain copy of a snapshot, to tamper with. */
const plain = (snapshot: MetricsSnapshot) =>
  JSON.parse(JSON.stringify(snapshot)) as {
    schema: string
    families: Array<Record<string, any>> // eslint-disable-line @typescript-eslint/no-explicit-any
  }
const asSnapshot = (value: unknown) => value as MetricsSnapshot

describe("the trusted renderer", () => {
  it("renders the catalogue's own snapshots, every family and every series", () => {
    const result = renderer.render(activeSnapshot())
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.series).toBe(188)
    expect(renderer.seriesCount).toBe(188)
    expect(parseExposition(result.text)).toHaveLength(14)
  })
  it("passes every registered label value, at its own position", () => {
    const allowed = new Set(
      WORKER_METRIC_DEFINITIONS.flatMap((d) =>
        (d.labels ?? []).flatMap((l) => [...l.values]),
      ),
    )
    const text = (renderer.render(activeSnapshot()) as { text: string }).text
    for (const family of parseExposition(text))
      for (const sample of family.samples)
        for (const [key, value] of Object.entries(sample.labels))
          if (key !== "le") expect(allowed.has(value)).toBe(true)
  })
  it("accepts a subset of the catalogue (a family that has nothing to say)", () => {
    const snapshot = plain(activeSnapshot())
    snapshot.families = snapshot.families.slice(0, 3)
    expect(renderer.render(asSnapshot(snapshot)).ok).toBe(true)
  })
  it("renders the registry and the adapter together when both catalogues are registered", () => {
    const own: MetricDefinition[] = [
      {
        name: "peephole_metrics_scrapes_total",
        type: "counter",
        help: "Scrapes served.",
      },
    ]
    const registry = createMetricsRegistry(own)
    registry.inc("peephole_metrics_scrapes_total")
    const joined = combineSnapshots(registry.snapshot(), activeSnapshot())
    expect(joined.ok).toBe(true)
    if (!joined.ok) return
    const both = createMetricsRenderer([...own, ...WORKER_METRIC_DEFINITIONS])
    const result = both.render(joined.snapshot)
    expect(result.ok && result.series).toBe(189)
    // but not through a renderer that only knows the worker catalogue
    expect(renderer.render(joined.snapshot)).toEqual({
      ok: false,
      reason: "UNREGISTERED",
    })
  })
})

describe("unregistered content never reaches the text", () => {
  const unregistered = { ok: false, reason: "UNREGISTERED" }
  const tampered = (change: (snapshot: ReturnType<typeof plain>) => void) => {
    const snapshot = plain(activeSnapshot())
    change(snapshot)
    return renderer.render(asSnapshot(snapshot))
  }
  const family = (snapshot: ReturnType<typeof plain>, name: string) => {
    const found = snapshot.families.find((f) => f.name === name)
    if (!found) throw new Error(name)
    return found
  }

  it("refuses a well-formed family that is not in the catalogue", () => {
    const extra: MetricFamilySnapshot = {
      name: "peephole_worker_evil_total",
      type: "counter",
      help: "Looks fine.",
      labelNames: [],
      samples: [{ labels: [], value: 1 }],
    }
    expect(
      tampered((s) => {
        s.families.push(extra as never)
      }),
    ).toEqual(unregistered)
    // the generic formatter would have rendered it
    expect(
      renderPrometheus({
        schema: METRICS_SNAPSHOT_SCHEMA,
        families: [extra],
      } as MetricsSnapshot).ok,
    ).toBe(true)
  })
  it.each([
    [
      "a new error code",
      "peephole_worker_job_errors_total",
      "code",
      "NEW_CODE",
    ],
    [
      "a user-looking value",
      "peephole_worker_jobs_total",
      "outcome",
      "user_42",
    ],
    [
      "a job-id-looking value",
      "peephole_worker_lease_total",
      "outcome",
      "job-3f2b6c1e",
    ],
    [
      "a case variant of a real value",
      "peephole_worker_jobs_total",
      "outcome",
      "OK",
    ],
    [
      "a real value of another label",
      "peephole_worker_jobs_total",
      "outcome",
      "install",
    ],
    [
      "a prefix of a real value",
      "peephole_worker_phase_duration_seconds",
      "phase",
      "inst",
    ],
  ])(
    "refuses %s even though its characters are valid",
    (_label, familyName, _labelName, value) => {
      expect(
        tampered((s) => {
          family(s, familyName).samples[0].labels[0] = value
        }),
      ).toEqual(unregistered)
    },
  )
  it("refuses a changed type, help text, label name, label count or histogram bounds", () => {
    expect(
      tampered((s) => {
        family(s, "peephole_worker_jobs_total").type = "gauge"
      }),
    ).toEqual(unregistered)
    expect(
      tampered((s) => {
        family(s, "peephole_worker_jobs_total").help = "Something else."
      }),
    ).toEqual(unregistered)
    expect(
      tampered((s) => {
        family(s, "peephole_worker_jobs_total").labelNames = ["state"]
      }),
    ).toEqual(unregistered)
    expect(
      tampered((s) => {
        const f = family(s, "peephole_worker_jobs_total")
        f.labelNames = ["outcome", "extra"]
        for (const sample of f.samples) sample.labels.push("ok")
      }),
    ).toEqual(unregistered)
    expect(
      tampered((s) => {
        const f = family(s, "peephole_worker_queue_wait_seconds")
        f.buckets = [...f.buckets.slice(0, -1), 301]
      }),
    ).toEqual(unregistered)
    expect(
      tampered((s) => {
        family(s, "peephole_worker_jobs_total").buckets = [1]
      }),
      // bounds on a counter are malformed: refused by the generic checks first
    ).toEqual({ ok: false, reason: "INVALID_SNAPSHOT" })
  })
  it("reports a malformed snapshot as malformed, not as unregistered, and a wrong schema as malformed", () => {
    expect(
      tampered((s) => {
        s.schema = "other"
      }),
    ).toEqual({ ok: false, reason: "INVALID_SNAPSHOT" })
    expect(
      tampered((s) => {
        family(s, "peephole_worker_jobs_total").samples[0].labels[0] = "a b"
      }),
    ).toEqual({ ok: false, reason: "INVALID_SNAPSHOT" })
  })
  it("never throws on hostile objects and never returns text on a failure", () => {
    const proxy = new Proxy(
      {},
      {
        get() {
          throw new Error("boom")
        },
      },
    )
    for (const input of [null, undefined, 5, "x", [], proxy]) {
      const result = renderer.render(input as never)
      expect(result.ok).toBe(false)
      expect("text" in result).toBe(false)
    }
  })
  it("keeps the generic limits", () => {
    const small = createMetricsRenderer(WORKER_METRIC_DEFINITIONS, {
      maxBytes: 100,
    })
    expect(small.render(activeSnapshot())).toEqual({
      ok: false,
      reason: "OUTPUT_TOO_LARGE",
    })
  })
})

describe("the trusted catalogue is itself validated", () => {
  it("refuses an invalid catalogue and a catalogue above the series cap at set-up", () => {
    expect(() =>
      createMetricsRenderer([{ name: "bad", type: "gauge", help: "Bad." }]),
    ).toThrow(/^METRICS_DEFINITION_/)
    expect(() =>
      createMetricsRenderer(WORKER_METRIC_DEFINITIONS, { maxSeries: 150 }),
    ).toThrow("METRICS_DEFINITION_SERIES_CAP")
  })
})
