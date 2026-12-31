import { WORKER_METRICS_DURATION_BUCKETS_MS } from "../preview-worker/workerMetrics"
import type { MetricDefinition } from "./metricsRegistry"

/**
 * The M1 catalogue: the series of the existing worker aggregator
 * (`services/preview-worker/workerMetrics.ts`) in Prometheus naming and base
 * units. Later milestones add their definitions here and update the totals in
 * docs/METRICS_DESIGN.md (section 8.1) in the same change.
 *
 * Every label value below is a closed enumeration copied from the aggregator;
 * nothing else can ever become a label value.
 */

const OUTCOME = ["ok", "failed"] as const
const JOB_ERROR_CODES = [
  "FETCH_FAILED",
  "INSTALL_FAILED",
  "BUILD_FAILED",
  "PUBLISH_FAILED",
  "RUNNER_TIMEOUT",
  "RUNNER_DISK_LIMIT",
  "RUNNER_UNAVAILABLE",
  "ARTIFACT_UNAVAILABLE",
  "UNKNOWN",
] as const
const LEASE_OUTCOMES = [
  "acknowledged",
  "acknowledge_lost",
  "released",
  "release_lost",
  "release_failed",
] as const
const RENEW_OUTCOMES = ["ok", "lost", "error"] as const
const CACHE_RESULTS = ["reused", "miss"] as const
const PHASES = ["fetch", "install", "build", "publish"] as const

/** The aggregator's bounds are milliseconds; the exposition unit is seconds. */
export const WORKER_DURATION_BUCKETS_SECONDS: readonly number[] = Object.freeze(
  WORKER_METRICS_DURATION_BUCKETS_MS.map((milliseconds) => milliseconds / 1000),
)

export const WORKER_METRIC_DEFINITIONS: readonly MetricDefinition[] =
  Object.freeze([
    {
      name: "peephole_worker_jobs_started_total",
      type: "counter",
      help: "Jobs a worker started.",
    },
    {
      name: "peephole_worker_queue_wait_unknown_total",
      type: "counter",
      help: "Jobs started whose queue wait could not be determined.",
    },
    {
      name: "peephole_worker_jobs_total",
      type: "counter",
      help: "Jobs finished, by outcome.",
      labels: [{ name: "outcome", values: OUTCOME }],
    },
    {
      name: "peephole_worker_job_errors_total",
      type: "counter",
      help: "Failed jobs, by error code.",
      labels: [{ name: "code", values: JOB_ERROR_CODES }],
    },
    {
      name: "peephole_worker_cleanup_total",
      type: "counter",
      help: "Sandbox cleanups, by outcome.",
      labels: [{ name: "outcome", values: OUTCOME }],
    },
    {
      name: "peephole_worker_lease_total",
      type: "counter",
      help: "Queue leases finished, by outcome.",
      labels: [{ name: "outcome", values: LEASE_OUTCOMES }],
    },
    {
      name: "peephole_worker_lease_renew_total",
      type: "counter",
      help: "Queue lease renewals, by outcome.",
      labels: [{ name: "outcome", values: RENEW_OUTCOMES }],
    },
    {
      name: "peephole_worker_cache_recheck_total",
      type: "counter",
      help: "Worker artifact cache rechecks, by result.",
      labels: [{ name: "result", values: CACHE_RESULTS }],
    },
    {
      name: "peephole_worker_phase_duration_seconds",
      type: "histogram",
      help: "Duration of a job phase in seconds.",
      labels: [{ name: "phase", values: PHASES }],
      buckets: WORKER_DURATION_BUCKETS_SECONDS,
    },
    {
      name: "peephole_worker_sandbox_allocation_seconds",
      type: "histogram",
      help: "Duration of a sandbox allocation in seconds.",
      buckets: WORKER_DURATION_BUCKETS_SECONDS,
    },
    {
      name: "peephole_worker_queue_wait_seconds",
      type: "histogram",
      help: "Time a job waited in the queue, in seconds.",
      buckets: WORKER_DURATION_BUCKETS_SECONDS,
    },
    {
      name: "peephole_worker_lease_duration_seconds",
      type: "histogram",
      help: "Duration of a queue lease in seconds.",
      buckets: WORKER_DURATION_BUCKETS_SECONDS,
    },
  ])
