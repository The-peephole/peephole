import { WORKER_METRICS_DURATION_BUCKETS_MS } from "../preview-worker/workerMetrics"
import {
  ADMISSION,
  ADMISSION_FAMILIES,
  ADMISSION_RESULTS,
  HTTP_DURATION,
  HTTP_DURATION_BUCKETS_SECONDS,
  HTTP_IN_FLIGHT,
  HTTP_REQUESTS,
  HTTP_ROUTES,
  HTTP_STATUS_CLASSES,
  HTTP_TIMED_ROUTES,
} from "./httpMetrics"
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
      name: "peephole_worker_lease_recovered_total",
      type: "counter",
      help: "Leases that took over a job from an expired lease.",
    },
    {
      name: "peephole_worker_job_duration_seconds",
      type: "histogram",
      help: "Seconds a worker spent on a job, by how it ended; cache reuse counts as ok.",
      labels: [{ name: "outcome", values: OUTCOME }],
      buckets: WORKER_DURATION_BUCKETS_SECONDS,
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

/** The only characters a label value may contain (same rule as the registry). */
const VERSION_LABEL = /^[A-Za-z0-9_.:+-]{1,40}$/

/** A version that cannot be a label value is exposed as `unknown`, never as free text. */
export function safeVersionLabel(version: unknown): string {
  return typeof version === "string" && VERSION_LABEL.test(version)
    ? version
    : "unknown"
}

/**
 * M2: the metrics module's own series. `version` is the single value the
 * `version` label may ever take in this process (already made safe by
 * `safeVersionLabel`).
 */
export function selfMetricDefinitions(
  version: string,
): readonly MetricDefinition[] {
  return Object.freeze([
    {
      name: "peephole_metrics_scrapes_total",
      type: "counter",
      help: "Scrapes of the metrics endpoint answered with an exposition.",
    },
    {
      name: "peephole_metrics_scrape_errors_total",
      type: "counter",
      help: "Scrapes answered with an error (busy or render failure).",
    },
    {
      name: "peephole_metrics_render_rejected_total",
      type: "counter",
      help: "Renders refused by the output boundary.",
    },
    {
      name: "peephole_build_info",
      type: "gauge",
      help: "Constant 1 labelled with the package version.",
      labels: [{ name: "version", values: [safeVersionLabel(version)] }],
    },
  ])
}

/**
 * M3: HTTP request and admission series (docs/METRICS_DESIGN.md 6.3), 198 series:
 * 13 routes x 4 status classes, 11 timed routes x (9 bounds + 3) histogram lines,
 * one gauge, 13 admission results. Every label value is a literal from
 * `httpMetrics.ts`, so no request can create a series.
 */
export function httpMetricDefinitions(): readonly MetricDefinition[] {
  return Object.freeze([
    {
      name: HTTP_REQUESTS,
      type: "counter",
      help: "HTTP responses completed by the preview API, by fixed route and status class.",
      labels: [
        { name: "route", values: HTTP_ROUTES },
        { name: "status_class", values: HTTP_STATUS_CLASSES },
      ],
    },
    {
      name: HTTP_DURATION,
      type: "histogram",
      help: "Seconds from request start to the completed response, by fixed route.",
      labels: [{ name: "route", values: HTTP_TIMED_ROUTES }],
      buckets: HTTP_DURATION_BUCKETS_SECONDS,
    },
    {
      name: HTTP_IN_FLIGHT,
      type: "gauge",
      help: "Requests currently being handled by the preview API.",
    },
    {
      name: ADMISSION,
      type: "counter",
      help: "Outcomes of preview job admission requests, by family and result.",
      labels: [
        { name: "family", values: ADMISSION_FAMILIES },
        { name: "result", values: ADMISSION_RESULTS },
      ],
    },
  ])
}
