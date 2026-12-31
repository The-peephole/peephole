import { WORKER_LOG_SCHEMA } from "./workerLog"

/**
 * In-process aggregation of the structured worker log (P3B-1).
 *
 * Feed it with `createWorkerMetrics().sink` as a `WorkerLogOptions.sink`.
 * Rules, shared with the log module:
 * - The series set is fixed at construction. Labels come only from the
 *   enumerations below; job ids, correlation ids, repositories and any other
 *   event field never become keys or values (bounded cardinality).
 * - Only allowlisted labels and finite non-negative durations are read; an
 *   event with an unknown label or an invalid duration contributes nothing
 *   for that series. An unknown queue wait is counted separately, never as 0.
 * - `record` and `sink` never throw and never return a promise. An event is
 *   read completely before anything is applied, so a hostile event (throwing
 *   getters, proxies) changes nothing rather than half of the state.
 * - `snapshot()` returns fresh plain JSON data on every call.
 *
 * Not wired into the worker or the production server yet (P3A-1d).
 */

export const WORKER_METRICS_SCHEMA = "peephole.worker-metrics.v1"

const BOUNDS_MS: readonly number[] = Object.freeze([
  5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000, 120000,
  300000,
])

export const WORKER_METRICS_DURATION_BUCKETS_MS: readonly number[] = BOUNDS_MS

export interface WorkerMetricsHistogram {
  count: number
  sumMs: number
  bucketCounts: number[]
}

export interface WorkerMetricsSnapshot {
  schema: typeof WORKER_METRICS_SCHEMA
  durationBucketsMs: number[]
  counters: {
    jobs_started_total: number
    queue_wait_unknown_total: number
    jobs_total: { ok: number; failed: number }
    /** Leases that took over a job from an expired lease of another worker (M6). */
    lease_recovered_total: number
    job_errors_total: {
      FETCH_FAILED: number
      INSTALL_FAILED: number
      BUILD_FAILED: number
      PUBLISH_FAILED: number
      RUNNER_TIMEOUT: number
      RUNNER_DISK_LIMIT: number
      RUNNER_UNAVAILABLE: number
      ARTIFACT_UNAVAILABLE: number
      UNKNOWN: number
    }
    cleanup_total: { ok: number; failed: number }
    lease_total: {
      acknowledged: number
      acknowledge_lost: number
      released: number
      release_lost: number
      release_failed: number
    }
    lease_renew_total: { ok: number; lost: number; error: number }
    cache_recheck_total: { reused: number; miss: number }
  }
  histograms: {
    phase_duration_ms: {
      fetch: WorkerMetricsHistogram
      install: WorkerMetricsHistogram
      build: WorkerMetricsHistogram
      publish: WorkerMetricsHistogram
    }
    /**
     * Wall time of a job run on the worker's monotonic clock, by how it ended
     * (M6). `ok` also holds jobs finished by reusing a cached artifact; those
     * are told apart by cache_recheck_total{reused}.
     */
    job_duration_ms: {
      ok: WorkerMetricsHistogram
      failed: WorkerMetricsHistogram
    }
    sandbox_allocation_ms: WorkerMetricsHistogram
    queue_wait_ms: WorkerMetricsHistogram
    lease_duration_ms: WorkerMetricsHistogram
  }
}

export interface WorkerMetrics {
  record(event: unknown): void
  readonly sink: (event: unknown) => void
  snapshot(): WorkerMetricsSnapshot
}

const PHASES = ["fetch", "install", "build", "publish"] as const
const CACHE_RESULTS = ["reused", "miss"] as const
const OUTCOMES = ["ok", "failed"] as const
const RENEW_OUTCOMES = ["ok", "lost", "error"] as const
const LEASE_OUTCOMES = [
  "acknowledged",
  "acknowledge_lost",
  "released",
  "release_lost",
  "release_failed",
] as const
const ERROR_CODES = [
  "FETCH_FAILED",
  "INSTALL_FAILED",
  "BUILD_FAILED",
  "PUBLISH_FAILED",
  "RUNNER_TIMEOUT",
  "RUNNER_DISK_LIMIT",
  "RUNNER_UNAVAILABLE",
  "ARTIFACT_UNAVAILABLE",
] as const

type ErrorLabel = (typeof ERROR_CODES)[number] | "UNKNOWN"

// Private copy: the exported array is frozen, this one is never exposed.
const BOUNDS: readonly number[] = [...WORKER_METRICS_DURATION_BUCKETS_MS]

/** Returns the matching known label, or undefined. Strict equality only. */
function pick<T extends string>(
  value: unknown,
  known: readonly T[],
): T | undefined {
  for (const label of known) {
    if (value === label) return label
  }
  return undefined
}

function validDuration(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
}

interface Histogram {
  count: number
  sumMs: number
  bucketCounts: number[]
}

function newHistogram(): Histogram {
  return {
    count: 0,
    sumMs: 0,
    bucketCounts: new Array<number>(BOUNDS.length + 1).fill(0),
  }
}

function observe(histogram: Histogram, value: number): void {
  let index = BOUNDS.length
  for (let i = 0; i < BOUNDS.length; i += 1) {
    if (value <= (BOUNDS[i] as number)) {
      index = i
      break
    }
  }
  histogram.bucketCounts[index] = (histogram.bucketCounts[index] ?? 0) + 1
  histogram.count += 1
  // A sum that would overflow to Infinity stays finite (JSON-safe).
  const sum = histogram.sumMs + value
  histogram.sumMs = Number.isFinite(sum) ? sum : Number.MAX_VALUE
}

function copyHistogram(histogram: Histogram): WorkerMetricsHistogram {
  return {
    count: histogram.count,
    sumMs: histogram.sumMs,
    bucketCounts: [...histogram.bucketCounts],
  }
}

function counterMap<T extends string>(labels: readonly T[]): Record<T, number> {
  const out = {} as Record<T, number>
  for (const label of labels) out[label] = 0
  return out
}

export function createWorkerMetrics(): WorkerMetrics {
  let jobsStarted = 0
  let queueWaitUnknown = 0
  let leaseRecovered = 0
  const jobs = counterMap(OUTCOMES)
  const jobDuration = { ok: newHistogram(), failed: newHistogram() }
  const jobErrors = counterMap<ErrorLabel>([...ERROR_CODES, "UNKNOWN"])
  const cleanup = counterMap(OUTCOMES)
  const lease = counterMap(LEASE_OUTCOMES)
  const renew = counterMap(RENEW_OUTCOMES)
  const cache = counterMap(CACHE_RESULTS)
  const phases = {
    fetch: newHistogram(),
    install: newHistogram(),
    build: newHistogram(),
    publish: newHistogram(),
  }
  const sandbox = newHistogram()
  const queueWait = newHistogram()
  const leaseDuration = newHistogram()

  /**
   * Reads everything it needs from the event first and returns the effect to
   * apply, so an event whose reading fails changes nothing. The returned
   * effect only touches private state and cannot throw.
   */
  const plan = (event: unknown): (() => void) | undefined => {
    if (event === null || typeof event !== "object") return undefined
    const source = event as Record<string, unknown>
    if (source.schema !== WORKER_LOG_SCHEMA) return undefined
    const name = source.event

    switch (name) {
      case "job_started": {
        const known = source.queueWaitKnown
        const rawWait = source.queueWaitMs
        const wait =
          known === true && validDuration(rawWait) ? rawWait : undefined
        return () => {
          jobsStarted += 1
          if (wait === undefined) queueWaitUnknown += 1
          else observe(queueWait, wait)
        }
      }
      case "cache_recheck": {
        const result = pick(source.result, CACHE_RESULTS)
        if (result === undefined) return undefined
        return () => {
          cache[result] += 1
        }
      }
      case "sandbox_allocated": {
        const duration = source.durationMs
        if (!validDuration(duration)) return undefined
        return () => observe(sandbox, duration)
      }
      case "phase_finished": {
        const phase = pick(source.phase, PHASES)
        const duration = source.durationMs
        if (phase === undefined || !validDuration(duration)) return undefined
        return () => observe(phases[phase], duration)
      }
      case "job_completed": {
        const duration =
          validDuration(source.durationMs) && source.durationKnown !== false
            ? source.durationMs
            : undefined
        return () => {
          jobs.ok += 1
          // an invalid duration is unknown: the job is counted, the histogram gets nothing
          if (duration !== undefined) observe(jobDuration.ok, duration)
        }
      }
      case "lease_acquired":
        // only a literal true counts: a missing or odd value is not a recovery
        return source.recovered === true
          ? () => {
              leaseRecovered += 1
            }
          : undefined
      case "job_failed": {
        const code: ErrorLabel =
          pick(source.errorCode, ERROR_CODES) ?? "UNKNOWN"
        const duration =
          validDuration(source.durationMs) && source.durationKnown !== false
            ? source.durationMs
            : undefined
        return () => {
          jobs.failed += 1
          jobErrors[code] += 1
          if (duration !== undefined) observe(jobDuration.failed, duration)
        }
      }
      case "cleanup_finished": {
        const outcome = pick(source.outcome, OUTCOMES)
        if (outcome === undefined) return undefined
        return () => {
          cleanup[outcome] += 1
        }
      }
      case "lease_renewed": {
        const outcome = pick(source.renewOutcome, RENEW_OUTCOMES)
        if (outcome === undefined) return undefined
        return () => {
          renew[outcome] += 1
        }
      }
      case "lease_finished": {
        const outcome = pick(source.leaseOutcome, LEASE_OUTCOMES)
        if (outcome === undefined) return undefined
        const rawDuration = source.durationMs
        const duration = validDuration(rawDuration) ? rawDuration : undefined
        return () => {
          lease[outcome] += 1
          if (duration !== undefined) observe(leaseDuration, duration)
        }
      }
      default:
        return undefined
    }
  }

  const record = (event: unknown): void => {
    try {
      const effect = plan(event)
      if (effect) effect()
    } catch {
      // metrics must never affect the caller
    }
  }

  return {
    record,
    sink: (event: unknown): void => {
      record(event)
    },
    snapshot(): WorkerMetricsSnapshot {
      return {
        schema: WORKER_METRICS_SCHEMA,
        durationBucketsMs: [...BOUNDS],
        counters: {
          jobs_started_total: jobsStarted,
          queue_wait_unknown_total: queueWaitUnknown,
          jobs_total: { ok: jobs.ok, failed: jobs.failed },
          lease_recovered_total: leaseRecovered,
          job_errors_total: { ...jobErrors },
          cleanup_total: { ok: cleanup.ok, failed: cleanup.failed },
          lease_total: { ...lease },
          lease_renew_total: { ...renew },
          cache_recheck_total: { ...cache },
        },
        histograms: {
          phase_duration_ms: {
            fetch: copyHistogram(phases.fetch),
            install: copyHistogram(phases.install),
            build: copyHistogram(phases.build),
            publish: copyHistogram(phases.publish),
          },
          job_duration_ms: {
            ok: copyHistogram(jobDuration.ok),
            failed: copyHistogram(jobDuration.failed),
          },
          sandbox_allocation_ms: copyHistogram(sandbox),
          queue_wait_ms: copyHistogram(queueWait),
          lease_duration_ms: copyHistogram(leaseDuration),
        },
      }
    },
  }
}
