import {
  WORKER_METRICS_DURATION_BUCKETS_MS,
  WORKER_METRICS_SCHEMA,
} from "../preview-worker/workerMetrics"
import { WORKER_METRIC_DEFINITIONS } from "./metricsCatalogue"
import {
  METRICS_SNAPSHOT_SCHEMA,
  type MetricDefinition,
  type MetricFamilySnapshot,
  type MetricSample,
  type MetricsSnapshot,
} from "./metricsRegistry"

/**
 * Adapter from the existing worker aggregator snapshot
 * (`WorkerMetricsSnapshot`, `peephole.worker-metrics.v1`) to a `MetricsSnapshot`.
 *
 * - The aggregator stays the only place that aggregates worker events; this
 *   adapter does **not** re-aggregate anything. It reads one snapshot and maps
 *   it: names and label values come from the catalogue (closed sets), the
 *   snapshot's keys are only used to look values up, and unknown keys are
 *   ignored.
 * - Histograms: the aggregator keeps per-bound counts (non-cumulative, `value
 *   <= bound`); the formatter turns them into cumulative `le` buckets. Bounds
 *   and sums are converted from milliseconds to seconds here, once.
 * - The input is read defensively and never mutated. A family whose data is
 *   missing or invalid contributes **no samples** (unknown, never zero); its
 *   `# HELP`/`# TYPE` stay so the family is still declared. A snapshot with the
 *   wrong schema or the wrong bucket bounds contributes no samples at all.
 * - Never throws.
 */

const COUNTER_SOURCES: Readonly<
  Record<string, (counters: Record<string, unknown>) => unknown>
> = {
  peephole_worker_jobs_started_total: (c) => c.jobs_started_total,
  peephole_worker_queue_wait_unknown_total: (c) => c.queue_wait_unknown_total,
  peephole_worker_jobs_total: (c) => c.jobs_total,
  peephole_worker_lease_recovered_total: (c) => c.lease_recovered_total,
  peephole_worker_job_errors_total: (c) => c.job_errors_total,
  peephole_worker_cleanup_total: (c) => c.cleanup_total,
  peephole_worker_lease_total: (c) => c.lease_total,
  peephole_worker_lease_renew_total: (c) => c.lease_renew_total,
  peephole_worker_cache_recheck_total: (c) => c.cache_recheck_total,
}

const HISTOGRAM_SOURCES: Readonly<
  Record<string, (histograms: Record<string, unknown>) => unknown>
> = {
  peephole_worker_phase_duration_seconds: (h) => h.phase_duration_ms,
  peephole_worker_job_duration_seconds: (h) => h.job_duration_ms,
  peephole_worker_sandbox_allocation_seconds: (h) => h.sandbox_allocation_ms,
  peephole_worker_queue_wait_seconds: (h) => h.queue_wait_ms,
  peephole_worker_lease_duration_seconds: (h) => h.lease_duration_ms,
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0

function familyOf(
  definition: MetricDefinition,
  samples: MetricSample[],
): MetricFamilySnapshot {
  return {
    name: definition.name,
    type: definition.type,
    help: definition.help,
    labelNames: (definition.labels ?? []).map((label) => label.name),
    ...(definition.buckets ? { buckets: [...definition.buckets] } : {}),
    samples,
  }
}

function counterSamples(
  definition: MetricDefinition,
  source: unknown,
): MetricSample[] {
  const labels = definition.labels ?? []
  if (labels.length === 0)
    return isCount(source) ? [{ labels: [], value: source }] : []
  if (labels.length !== 1 || !isRecord(source)) return []
  const label = labels[0] as { values: readonly string[] }
  const samples: MetricSample[] = []
  for (const value of label.values) {
    const count = source[value]
    // one invalid value makes the whole family unknown: a partial family would
    // look like a real zero for the missing label values
    if (!isCount(count)) return []
    samples.push({ labels: [value], value: count })
  }
  return samples
}

function histogramSample(
  labelValues: readonly string[],
  source: unknown,
): MetricSample | undefined {
  if (!isRecord(source)) return undefined
  const { count, sumMs, bucketCounts } = source
  if (
    !isCount(count) ||
    typeof sumMs !== "number" ||
    !Number.isFinite(sumMs) ||
    sumMs < 0 ||
    !Array.isArray(bucketCounts) ||
    bucketCounts.length !== WORKER_METRICS_DURATION_BUCKETS_MS.length + 1 ||
    !bucketCounts.every(isCount)
  )
    return undefined
  const total = (bucketCounts as number[]).reduce((a, b) => a + b, 0)
  if (!Number.isSafeInteger(total) || total !== count) return undefined
  return {
    labels: [...labelValues],
    bucketCounts: [...(bucketCounts as number[])],
    count,
    // milliseconds -> seconds, exactly once
    sum: sumMs / 1000,
  }
}

function histogramSamples(
  definition: MetricDefinition,
  source: unknown,
): MetricSample[] {
  const labels = definition.labels ?? []
  if (labels.length === 0) {
    const sample = histogramSample([], source)
    return sample ? [sample] : []
  }
  if (labels.length !== 1 || !isRecord(source)) return []
  const label = labels[0] as { values: readonly string[] }
  const samples: MetricSample[] = []
  for (const value of label.values) {
    const sample = histogramSample([value], source[value])
    if (!sample) return []
    samples.push(sample)
  }
  return samples
}

function sameBounds(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length === WORKER_METRICS_DURATION_BUCKETS_MS.length &&
    value.every(
      (bound, position) =>
        bound === WORKER_METRICS_DURATION_BUCKETS_MS[position],
    )
  )
}

export function workerSnapshotToMetrics(snapshot: unknown): MetricsSnapshot {
  let counters: Record<string, unknown> | undefined
  let histograms: Record<string, unknown> | undefined
  try {
    if (
      isRecord(snapshot) &&
      snapshot.schema === WORKER_METRICS_SCHEMA &&
      sameBounds(snapshot.durationBucketsMs)
    ) {
      if (isRecord(snapshot.counters)) counters = snapshot.counters
      if (isRecord(snapshot.histograms)) histograms = snapshot.histograms
    }
  } catch {
    counters = undefined
    histograms = undefined
  }

  const families: MetricFamilySnapshot[] = []
  for (const definition of WORKER_METRIC_DEFINITIONS) {
    let samples: MetricSample[] = []
    try {
      const counterSource = COUNTER_SOURCES[definition.name]
      const histogramSource = HISTOGRAM_SOURCES[definition.name]
      if (counterSource && counters) {
        samples = counterSamples(definition, counterSource(counters))
      } else if (histogramSource && histograms) {
        samples = histogramSamples(definition, histogramSource(histograms))
      }
    } catch {
      samples = []
    }
    families.push(familyOf(definition, samples))
  }
  return deepFreezeSnapshot({ schema: METRICS_SNAPSHOT_SCHEMA, families })
}

function deepFreezeSnapshot<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const item of Object.values(value as Record<string, unknown>))
      deepFreezeSnapshot(item)
    Object.freeze(value)
  }
  return value
}
