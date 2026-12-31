/**
 * M4 observations for the real-server harness (tests/realServerReadiness.test.ts).
 *
 * Pure classifiers over a scraped exposition (judged with the strict parser)
 * and over sampled timelines, so they can be tested without a host
 * (tests/metricsM4Observation.test.ts) and then used unchanged on the real
 * one. Every verdict is a fixed code with numeric details only.
 *
 * Tolerances are defined here, before any run, and are part of the check:
 * - RSS is read from /proc and from the process itself at slightly different
 *   instants: it must lie within [low x (1 - 15%) - 16 MiB, high x (1 + 15%) + 16 MiB]
 *   of the /proc values read just before and just after the scrape;
 * - uptime must be within [elapsed since spawn - 5 s, elapsed since spawn + 1 s];
 * - the wall-clock success stamp plus the collector age must equal "now" within 5 s.
 */
import type { ParsedFamily } from "./prometheusTextParser"
import { parseExposition } from "./prometheusTextParser"
import type { Observation } from "./metricsObservation"

export const RSS_TOLERANCE_FRACTION = 0.15
export const RSS_TOLERANCE_ABSOLUTE_BYTES = 16 * 1024 * 1024
export const UPTIME_LOW_SLACK_SECONDS = 5
export const UPTIME_HIGH_SLACK_SECONDS = 1
export const WALL_CLOCK_SLACK_SECONDS = 5
export const COLLECTOR_INTERVAL_SECONDS = 15
export const STALE_AFTER_SECONDS = 4 * COLLECTOR_INTERVAL_SECONDS

const pass = (
  code: string,
  detail?: Record<string, number | boolean>,
): Observation => ({
  verdict: "PASS",
  code,
  ...(detail ? { detail } : {}),
})
const fail = (
  code: string,
  detail?: Record<string, number | boolean>,
): Observation => ({
  verdict: "FAIL",
  code,
  ...(detail ? { detail } : {}),
})

export type Series = ReadonlyMap<string, number>

/** name{label values joined by ,} -> value; "name" for a series without labels. */
export function indexExposition(families: readonly ParsedFamily[]): Series {
  const out = new Map<string, number>()
  for (const family of families)
    for (const sample of family.samples) {
      const labels = Object.entries(sample.labels)
        .map(([k, v]) => `${k}="${v}"`)
        .join(",")
      out.set(
        labels === "" ? sample.name : `${sample.name}{${labels}}`,
        sample.value,
      )
    }
  return out
}

export function parseSeries(text: string): Series | null {
  try {
    return indexExposition(parseExposition(text))
  } catch {
    return null
  }
}

const COLLECTORS = ["shared_db", "process", "readiness"] as const

export function classifyCollectorsFresh(
  series: Series,
  nowWallSeconds: number,
): Observation {
  const detail: Record<string, number | boolean> = {}
  for (const collector of COLLECTORS) {
    const ok = series.get(
      `peephole_collector_last_run_ok{collector="${collector}"}`,
    )
    const runs = series.get(
      `peephole_collector_runs_total{collector="${collector}",result="ok"}`,
    )
    const age = series.get(
      `peephole_collector_age_seconds{collector="${collector}"}`,
    )
    const stamp = series.get(
      `peephole_collector_last_success_timestamp_seconds{collector="${collector}"}`,
    )
    detail[`${collector}Runs`] = runs ?? -1
    if (ok !== 1)
      return fail(
        `COLLECTOR_${collector.toUpperCase()}_LAST_RUN_NOT_OK`,
        detail,
      )
    if (runs === undefined || runs < 1)
      return fail(`COLLECTOR_${collector.toUpperCase()}_NO_SUCCESS`, detail)
    if (age === undefined || age < 0 || age >= STALE_AFTER_SECONDS)
      return fail(
        `COLLECTOR_${collector.toUpperCase()}_AGE_OUT_OF_RANGE`,
        detail,
      )
    if (
      stamp === undefined ||
      Math.abs(nowWallSeconds - stamp - age) > WALL_CLOCK_SLACK_SECONDS
    )
      return fail(
        `COLLECTOR_${collector.toUpperCase()}_STAMP_INCONSISTENT`,
        detail,
      )
  }
  return pass("COLLECTORS_FRESH_AND_OK", detail)
}

const SHARED_ZERO_SERIES: string[] = (() => {
  const names: string[] = []
  for (const family of ["static", "fullstack"]) {
    for (const state of ["queued", "delayed", "leased"])
      names.push(
        `peephole_shared_queue_depth{family="${family}",state="${state}"}`,
      )
    names.push(
      `peephole_shared_queue_oldest_available_age_seconds{family="${family}"}`,
    )
    names.push(`peephole_shared_queue_expired_leases{family="${family}"}`)
  }
  for (const status of [
    "queued",
    "fetching",
    "installing",
    "building",
    "publishing",
  ])
    names.push(`peephole_shared_preview_jobs_active{status="${status}"}`)
  names.push(
    "peephole_shared_inflight_duplicate_jobs",
    "peephole_shared_inflight_duplicate_keys",
    "peephole_shared_max_active_jobs_per_requester",
    "peephole_shared_artifact_cache_entries",
    "peephole_shared_artifact_cache_expired_unpurged",
  )
  return names
})()

/** An empty database after a successful read: 20 REAL zeros, and no series at all for the in-memory backend queue. */
export function classifyEmptyDatabaseZeros(series: Series): Observation {
  const missing = SHARED_ZERO_SERIES.filter((name) => !series.has(name))
  if (missing.length > 0)
    return fail("EMPTY_DB_SERIES_MISSING", { missing: missing.length })
  const nonZero = SHARED_ZERO_SERIES.filter((name) => series.get(name) !== 0)
  if (nonZero.length > 0)
    return fail("EMPTY_DB_NOT_ZERO", { nonZero: nonZero.length })
  const backend = [...series.keys()].filter(
    (key) =>
      key.startsWith("peephole_shared_queue_") &&
      key.includes('family="backend"'),
  )
  if (backend.length > 0)
    return fail("BACKEND_QUEUE_SERIES_PRESENT", { backend: backend.length })
  return pass("EMPTY_DB_REAL_ZEROS_BACKEND_OMITTED", {
    series: SHARED_ZERO_SERIES.length,
  })
}

export function classifyWorkerLoops(series: Series): Observation {
  const states = ["starting", "idle", "busy", "draining", "stopped"]
  const total = (family: string) =>
    states.reduce(
      (n, state) =>
        n +
        (series.get(
          `peephole_worker_loops{family="${family}",state="${state}"}`,
        ) ?? 0),
      0,
    )
  for (const family of ["static", "backend", "fullstack"])
    for (const state of states)
      if (
        !series.has(
          `peephole_worker_loops{family="${family}",state="${state}"}`,
        )
      )
        return fail("WORKER_LOOPS_SERIES_MISSING")
  const idle = (family: string) =>
    series.get(`peephole_worker_loops{family="${family}",state="idle"}`) ?? 0
  const detail = {
    staticLoops: total("static"),
    backendLoops: total("backend"),
    fullstackLoops: total("fullstack"),
  }
  if (detail.staticLoops < 1) return fail("WORKER_LOOPS_NO_STATIC", detail)
  if (detail.backendLoops !== 1 || detail.fullstackLoops !== 1)
    return fail("WORKER_LOOPS_COUNT", detail)
  // an idle, ready server: every loop idle (none busy, draining or stopped)
  if (
    idle("static") !== detail.staticLoops ||
    idle("backend") !== 1 ||
    idle("fullstack") !== 1
  )
    return fail("WORKER_LOOPS_NOT_ALL_IDLE", detail)
  return pass("WORKER_LOOPS_ALL_IDLE", detail)
}

export function classifyProcessResources(
  series: Series,
  context: {
    rssBeforeBytes: number
    rssAfterBytes: number
    secondsSinceSpawn: number
  },
): Observation {
  const rss = series.get("peephole_process_resident_memory_bytes")
  const heap = series.get("peephole_process_heap_used_bytes")
  const uptime = series.get("peephole_process_uptime_seconds")
  if (rss === undefined || heap === undefined || uptime === undefined)
    return fail("PROCESS_SERIES_MISSING")
  const low = Math.min(context.rssBeforeBytes, context.rssAfterBytes)
  const high = Math.max(context.rssBeforeBytes, context.rssAfterBytes)
  const detail = {
    rssMiB: Math.round(rss / 1048576),
    procRssLowMiB: Math.round(low / 1048576),
    procRssHighMiB: Math.round(high / 1048576),
    heapMiB: Math.round(heap / 1048576),
    uptimeSeconds: Math.round(uptime),
    sinceSpawnSeconds: Math.round(context.secondsSinceSpawn),
  }
  const floor =
    low * (1 - RSS_TOLERANCE_FRACTION) - RSS_TOLERANCE_ABSOLUTE_BYTES
  const ceiling =
    high * (1 + RSS_TOLERANCE_FRACTION) + RSS_TOLERANCE_ABSOLUTE_BYTES
  if (rss < floor || rss > ceiling)
    return fail("PROCESS_RSS_OUT_OF_TOLERANCE", detail)
  if (heap <= 0 || heap > rss) return fail("PROCESS_HEAP_IMPLAUSIBLE", detail)
  if (
    uptime < context.secondsSinceSpawn - UPTIME_LOW_SLACK_SECONDS ||
    uptime > context.secondsSinceSpawn + UPTIME_HIGH_SLACK_SECONDS
  )
    return fail("PROCESS_UPTIME_OUT_OF_TOLERANCE", detail)
  const p50 = series.get('peephole_event_loop_delay_seconds{quantile="0.5"}')
  const p99 = series.get('peephole_event_loop_delay_seconds{quantile="0.99"}')
  const max = series.get('peephole_event_loop_delay_seconds{quantile="max"}')
  if (p50 === undefined || p99 === undefined || max === undefined)
    return fail("PROCESS_EVENT_LOOP_MISSING", detail)
  if (!(p50 >= 0 && p50 <= p99 && p99 <= max && Number.isFinite(max)))
    return fail("PROCESS_EVENT_LOOP_NOT_ORDERED", detail)
  return pass("PROCESS_RESOURCES_WITHIN_TOLERANCE", detail)
}

export const READINESS_CHECKS = [
  "database",
  "disk",
  "workers.static",
  "workers.backend",
  "workers.fullstack",
  "maintenance",
] as const

export function classifyReadinessMirror(
  series: Series,
  expected: Readonly<Record<string, 0 | 1>>,
): Observation {
  let mismatched = 0
  for (const check of READINESS_CHECKS) {
    const value = series.get(`peephole_readiness_check_ok{check="${check}"}`)
    if (value === undefined)
      return fail("READINESS_MIRROR_CHECK_MISSING", { mismatched })
    if (value !== expected[check]) mismatched += 1
  }
  return mismatched === 0
    ? pass("READINESS_MIRROR_MATCHES")
    : fail("READINESS_MIRROR_MISMATCH", { mismatched })
}

export function classifyFreshnessGaugesIndependent(
  series: Series,
): Observation {
  // the age of the collector is not the age of the result: both must be present for the mirror
  const age = series.get(
    'peephole_collector_age_seconds{collector="readiness"}',
  )
  return age !== undefined
    ? pass("READINESS_COLLECTOR_AGE_PRESENT")
    : fail("READINESS_COLLECTOR_AGE_MISSING")
}

// ------------------------------------------------------------------- DB outage

export interface OutageSample {
  /** Seconds since the database was stopped (negative before). */
  readonly t: number
  readonly scrapeStatus: number | null
  readonly healthzStatus: number | null
  readonly readyzStatus: number | null
  readonly sharedErrors: number | null
  readonly sharedTimeouts: number | null
  readonly sharedOk: number | null
  readonly sharedLastOk: number | null
  readonly sharedAgeSeconds: number | null
  readonly cacheEntriesPresent: boolean
  readonly processLastOk: number | null
  /** Sessions named peephole_metrics seen by the harness (null while the database is down). */
  readonly collectorSessions: number | null
}

export function sampleFromExposition(
  text: string | null,
  extra: {
    t: number
    healthzStatus: number | null
    readyzStatus: number | null
    collectorSessions: number | null
  },
): OutageSample {
  const series = text === null ? null : parseSeries(text)
  const get = (key: string) => series?.get(key) ?? null
  return {
    ...extra,
    scrapeStatus: series === null ? null : 200,
    sharedErrors: get(
      'peephole_collector_runs_total{collector="shared_db",result="error"}',
    ),
    sharedTimeouts: get(
      'peephole_collector_runs_total{collector="shared_db",result="timeout"}',
    ),
    sharedOk: get(
      'peephole_collector_runs_total{collector="shared_db",result="ok"}',
    ),
    sharedLastOk: get('peephole_collector_last_run_ok{collector="shared_db"}'),
    sharedAgeSeconds: get(
      'peephole_collector_age_seconds{collector="shared_db"}',
    ),
    cacheEntriesPresent:
      series?.has("peephole_shared_artifact_cache_entries") ?? false,
    processLastOk: get('peephole_collector_last_run_ok{collector="process"}'),
  }
}

/** During the outage (t >= 0, before the database returned): the contract of 8.4. */
export function classifyOutageDuring(
  samples: readonly OutageSample[],
): Observation[] {
  const during = samples.filter((s) => s.t >= 0)
  const out: Observation[] = []
  if (during.length < 3)
    return [{ verdict: "INCONCLUSIVE", code: "OUTAGE_TOO_FEW_SAMPLES" }]
  out.push(
    during.every((s) => s.scrapeStatus === 200)
      ? pass("OUTAGE_SCRAPES_ALL_200", { samples: during.length })
      : fail("OUTAGE_SCRAPE_FAILED", { samples: during.length }),
  )
  out.push(
    during.every((s) => s.healthzStatus === 200)
      ? pass("OUTAGE_HEALTHZ_ALWAYS_200")
      : fail("OUTAGE_HEALTHZ_NOT_200"),
  )
  out.push(
    during.some((s) => s.readyzStatus === 503)
      ? pass("OUTAGE_READYZ_503_OBSERVED")
      : fail("OUTAGE_READYZ_NEVER_503"),
  )
  const failures = (s: OutageSample) =>
    (s.sharedErrors ?? 0) + (s.sharedTimeouts ?? 0)
  const first = during[0] as OutageSample
  const last = during[during.length - 1] as OutageSample
  out.push(
    failures(last) > failures(first) && during.some((s) => s.sharedLastOk === 0)
      ? pass("OUTAGE_ERRORS_OR_TIMEOUTS_RECORDED", {
          before: failures(first),
          after: failures(last),
        })
      : fail("OUTAGE_FAILURES_NOT_RECORDED", {
          before: failures(first),
          after: failures(last),
        }),
  )
  // successes stop: no success is counted while the database is down
  out.push(
    (last.sharedOk ?? 0) === (first.sharedOk ?? 0)
      ? pass("OUTAGE_NO_SUCCESS_COUNTED")
      : fail("OUTAGE_SUCCESS_COUNTED_WHILE_DOWN"),
  )
  const ages = during
    .map((s) => s.sharedAgeSeconds)
    .filter((a): a is number => a !== null)
  out.push(
    ages.length >= 2 &&
      ages.every((age, i) => i === 0 || age >= (ages[i - 1] as number))
      ? pass("OUTAGE_AGE_NEVER_DECREASES", { samples: ages.length })
      : fail("OUTAGE_AGE_DECREASED_OR_MISSING", { samples: ages.length }),
  )
  // value kept while fresh (age < 55 s), omitted once stale (age > 61 s): never a zero in between
  const fresh = during.filter(
    (s) =>
      s.sharedAgeSeconds !== null &&
      s.sharedAgeSeconds < STALE_AFTER_SECONDS - 5,
  )
  const stale = during.filter(
    (s) =>
      s.sharedAgeSeconds !== null &&
      s.sharedAgeSeconds > STALE_AFTER_SECONDS + 1,
  )
  out.push(
    fresh.length > 0 && fresh.every((s) => s.cacheEntriesPresent)
      ? pass("OUTAGE_LAST_VALUE_KEPT_WHILE_FRESH", { samples: fresh.length })
      : fail("OUTAGE_VALUE_LOST_TOO_EARLY", { samples: fresh.length }),
  )
  out.push(
    stale.length > 0 && stale.every((s) => !s.cacheEntriesPresent)
      ? pass("OUTAGE_VALUE_OMITTED_WHEN_STALE", { samples: stale.length })
      : stale.length === 0
        ? { verdict: "INCONCLUSIVE", code: "OUTAGE_NEVER_REACHED_STALE" }
        : fail("OUTAGE_STALE_VALUE_STILL_SERVED", { samples: stale.length }),
  )
  out.push(
    during.every((s) => s.processLastOk === 1)
      ? pass("OUTAGE_OTHER_COLLECTORS_UNAFFECTED")
      : fail("OUTAGE_OTHER_COLLECTOR_AFFECTED"),
  )
  return out
}

export function classifyCollectorSessions(
  samples: readonly OutageSample[],
): Observation {
  const seen = samples
    .map((s) => s.collectorSessions)
    .filter((n): n is number => n !== null)
  if (seen.length === 0)
    return { verdict: "INCONCLUSIVE", code: "NO_COLLECTOR_SESSION_SAMPLES" }
  const max = Math.max(...seen)
  return max <= 1
    ? pass("AT_MOST_ONE_COLLECTOR_SESSION", { samples: seen.length, max })
    : fail("COLLECTOR_SESSIONS_ACCUMULATED", { samples: seen.length, max })
}

/** After the database returned: the collector succeeds again and the values are back. */
export function classifyOutageRecovery(
  before: OutageSample,
  after: OutageSample,
): Observation[] {
  return [
    (after.sharedOk ?? 0) > (before.sharedOk ?? 0) && after.sharedLastOk === 1
      ? pass("RECOVERY_COLLECTOR_SUCCEEDED_AGAIN", {
          okBefore: before.sharedOk ?? -1,
          okAfter: after.sharedOk ?? -1,
        })
      : fail("RECOVERY_COLLECTOR_DID_NOT_RECOVER"),
    after.cacheEntriesPresent
      ? pass("RECOVERY_VALUES_BACK")
      : fail("RECOVERY_VALUES_STILL_OMITTED"),
    after.sharedAgeSeconds !== null &&
    after.sharedAgeSeconds < COLLECTOR_INTERVAL_SECONDS + 5
      ? pass("RECOVERY_AGE_RESET")
      : fail("RECOVERY_AGE_NOT_RESET"),
  ]
}

// ------------------------------------------------------- safety of stopping pgtest

export interface ClusterSessionRow {
  readonly datname: string | null
  readonly usename: string | null
  readonly application_name: string | null
  readonly backend_type: string
  readonly pid: number
}

/**
 * pgtest may be stopped only if every client session on the cluster belongs to
 * this verification: the dedicated database and its login role (the harness
 * and the server child), or the maintenance connections the operator's own
 * script makes. Anything else (another database with a client, another role)
 * means someone else may depend on it: not safe, nothing is stopped.
 */
export function classifyOutageSafety(
  rows: readonly ClusterSessionRow[],
  allowed: { database: string; role: string },
): Observation {
  const clients = rows.filter((row) => row.backend_type === "client backend")
  const foreign = clients.filter(
    (row) =>
      !(
        (row.datname === allowed.database && row.usename === allowed.role) ||
        (row.datname === "postgres" && row.usename === "postgres")
      ),
  )
  return foreign.length === 0
    ? pass("OUTAGE_ONLY_OUR_SESSIONS", { clientSessions: clients.length })
    : fail("OUTAGE_FOREIGN_SESSIONS", {
        clientSessions: clients.length,
        foreign: foreign.length,
      })
}
