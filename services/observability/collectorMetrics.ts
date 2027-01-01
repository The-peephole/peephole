import {
  COLLECTOR_AGE,
  COLLECTOR_LAST_OK,
  COLLECTOR_LAST_SUCCESS,
  COLLECTOR_NAMES,
  COLLECTOR_RUNS,
} from "./collector"
import type { MetricDefinition } from "./metricsRegistry"

/**
 * M4 series (docs/METRICS_DESIGN.md 6.4, 6.6, 6.7): state read from PostgreSQL,
 * worker loops, the process, the readiness mirror and collector freshness.
 * Every label value is a literal below; nothing read from the database or the
 * process can become a label value (the collectors map rows to these sets).
 */

export const QUEUE_FAMILIES = ["static", "backend", "fullstack"] as const
export type QueueFamily = (typeof QUEUE_FAMILIES)[number]
/**
 * queued: runnable now (status queued, available_at reached); delayed: queued
 * but available_at is still in the future (a released retry); leased: held by
 * a worker with an unexpired lease. A lease that expired is runnable again and
 * is counted by `shared_queue_expired_leases`, not here.
 */
export const QUEUE_STATES = ["queued", "delayed", "leased"] as const
export const ACTIVE_JOB_STATUSES = [
  "queued",
  "fetching",
  "installing",
  "building",
  "publishing",
] as const
export const WORKER_LOOP_STATES = [
  "starting",
  "idle",
  "busy",
  "draining",
  "stopped",
] as const
export const READINESS_CHECK_NAMES = [
  "database",
  "disk",
  "workers.static",
  "workers.backend",
  "workers.fullstack",
  "maintenance",
] as const
export const EVENT_LOOP_QUANTILES = ["0.5", "0.99", "max"] as const

export const SHARED = {
  queueDepth: "peephole_shared_queue_depth",
  queueOldestAge: "peephole_shared_queue_oldest_available_age_seconds",
  queueExpiredLeases: "peephole_shared_queue_expired_leases",
  jobsActive: "peephole_shared_preview_jobs_active",
  duplicateJobs: "peephole_shared_inflight_duplicate_jobs",
  duplicateKeys: "peephole_shared_inflight_duplicate_keys",
  executingDuplicateJobs: "peephole_shared_executing_duplicate_jobs",
  executingDuplicateKeys: "peephole_shared_executing_duplicate_keys",
  queueBlockedSameKey: "peephole_shared_queue_blocked_same_key",
  maxPerRequester: "peephole_shared_max_active_jobs_per_requester",
  cacheEntries: "peephole_shared_artifact_cache_entries",
  cacheExpiredUnpurged: "peephole_shared_artifact_cache_expired_unpurged",
} as const
export const PROCESS = {
  rss: "peephole_process_resident_memory_bytes",
  heap: "peephole_process_heap_used_bytes",
  uptime: "peephole_process_uptime_seconds",
  eventLoop: "peephole_event_loop_delay_seconds",
  workerLoops: "peephole_worker_loops",
} as const
export const READINESS_CHECK_OK = "peephole_readiness_check_ok"

const family = { name: "family", values: QUEUE_FAMILIES }

/** 73 series: 28 shared, 6 process, 15 worker loops, 6 readiness, 18 freshness. */
export function collectorMetricDefinitions(): readonly MetricDefinition[] {
  return Object.freeze([
    {
      name: SHARED.queueDepth,
      type: "gauge",
      help: "Queue rows by family and state, read from PostgreSQL by the collector.",
      labels: [family, { name: "state", values: QUEUE_STATES }],
    },
    {
      name: SHARED.queueOldestAge,
      type: "gauge",
      help: "Seconds the longest-waiting runnable queue row has waited on the database clock, 0 when none waits.",
      labels: [family],
    },
    {
      name: SHARED.queueExpiredLeases,
      type: "gauge",
      help: "Leased queue rows whose lease expired on the database clock.",
      labels: [family],
    },
    {
      name: SHARED.jobsActive,
      type: "gauge",
      help: "Preview jobs in a non-terminal status as stored, by status.",
      labels: [{ name: "status", values: ACTIVE_JOB_STATUSES }],
    },
    {
      name: SHARED.duplicateJobs,
      type: "gauge",
      help: "Active preview jobs beyond the first for the same build cache key.",
    },
    {
      name: SHARED.duplicateKeys,
      type: "gauge",
      help: "Build cache keys shared by more than one active preview job.",
    },
    {
      name: SHARED.executingDuplicateJobs,
      type: "gauge",
      help: "Jobs past queued beyond the first for the same build cache key: real duplicate execution, queued followers not counted.",
    },
    {
      name: SHARED.executingDuplicateKeys,
      type: "gauge",
      help: "Build cache keys executed by more than one job past queued.",
    },
    {
      name: SHARED.queueBlockedSameKey,
      type: "gauge",
      help: "Runnable queued static rows held back by a leased sibling with the same cache key (Singleflight); 0 when the feature is off.",
    },
    {
      name: SHARED.maxPerRequester,
      type: "gauge",
      help: "The largest number of active preview jobs of any one requester, without naming it.",
    },
    {
      name: SHARED.cacheEntries,
      type: "gauge",
      help: "Artifact cache rows that have not expired.",
    },
    {
      name: SHARED.cacheExpiredUnpurged,
      type: "gauge",
      help: "Artifact cache rows past their expiry that are not purged yet.",
    },
    {
      name: PROCESS.rss,
      type: "gauge",
      help: "Resident set size of this process in bytes.",
    },
    {
      name: PROCESS.heap,
      type: "gauge",
      help: "V8 heap in use by this process in bytes.",
    },
    {
      name: PROCESS.uptime,
      type: "gauge",
      help: "Seconds since this process started.",
    },
    {
      name: PROCESS.eventLoop,
      type: "gauge",
      help: "Event loop delay in seconds over the last collection window.",
      labels: [{ name: "quantile", values: EVENT_LOOP_QUANTILES }],
    },
    {
      name: PROCESS.workerLoops,
      type: "gauge",
      help: "Worker loops of this process by family and state.",
      labels: [family, { name: "state", values: WORKER_LOOP_STATES }],
    },
    {
      name: READINESS_CHECK_OK,
      type: "gauge",
      help: "Last result of each readiness check, 1 ok or 0 failing; omitted until it has run.",
      labels: [{ name: "check", values: READINESS_CHECK_NAMES }],
    },
    {
      name: COLLECTOR_LAST_SUCCESS,
      type: "gauge",
      help: "Wall-clock time of the last successful collector run in Unix seconds.",
      labels: [{ name: "collector", values: COLLECTOR_NAMES }],
    },
    {
      name: COLLECTOR_AGE,
      type: "gauge",
      help: "Seconds since the last successful collector run on the monotonic clock.",
      labels: [{ name: "collector", values: COLLECTOR_NAMES }],
    },
    {
      name: COLLECTOR_RUNS,
      type: "counter",
      help: "Collector runs by result.",
      labels: [
        { name: "collector", values: COLLECTOR_NAMES },
        { name: "result", values: ["ok", "error", "timeout"] },
      ],
    },
    {
      name: COLLECTOR_LAST_OK,
      type: "gauge",
      help: "1 when the last collector run succeeded, 0 when it failed or timed out; omitted before the first run.",
      labels: [{ name: "collector", values: COLLECTOR_NAMES }],
    },
  ])
}
