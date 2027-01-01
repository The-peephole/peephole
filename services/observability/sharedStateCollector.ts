import type {
  SqlExecutor,
  TransactionOptions,
} from "../preview-api/postgres/database"
import type { CollectorDefinition, GaugeValue } from "./collector"
import {
  ACTIVE_JOB_STATUSES,
  QUEUE_FAMILIES,
  QUEUE_STATES,
  SHARED,
  type QueueFamily,
} from "./collectorMetrics"

/**
 * The `shared_db` collector (docs/METRICS_DESIGN.md 6.4): facts about shared
 * state, read from PostgreSQL in the background, never on a request or a scrape.
 *
 * Database contract:
 * - ONE connection of the product pool, for one short READ ONLY transaction
 *   (`SET TRANSACTION READ ONLY`, then `SET LOCAL statement_timeout`,
 *   `lock_timeout` and `idle_in_transaction_session_timeout`), released by the
 *   pool wrapper's `finally` on success, error and timeout alike. Waiting for a
 *   connection is bounded by the pool's own `connectionTimeoutMillis`.
 * - Only SELECT and SET LOCAL. No write, no DDL, no lock-taking read (no FOR
 *   UPDATE). A test checks every statement against that allowlist.
 * - Every age is computed by the database in the statement (`now()`), never
 *   from a worker's clock; the process only reads the number back.
 * - No requester id, cache key, job id or payload leaves the statements: they
 *   return counts and ages only.
 */

export const SHARED_APPLICATION_NAME = "peephole_metrics"
export const SHARED_STATEMENT_TIMEOUT_MS = 3_000
export const SHARED_LOCK_TIMEOUT_MS = 500
export const SHARED_IDLE_IN_TRANSACTION_TIMEOUT_MS = 5_000
/** The whole transaction, checked between statements, so the connection is never held for long. */
export const SHARED_TRANSACTION_BUDGET_MS = 8_000
/**
 * The client-side backstop: past this the CONNECTION IS DESTROYED (a server
 * that stops answering cannot be reached by statement_timeout). Also fired by
 * the runner's abort signal on timeout and on stop.
 */
export const SHARED_TRANSACTION_ABORT_MS = 12_000

export interface SharedStateReader {
  transaction<T>(
    operation: (client: SqlExecutor) => Promise<T>,
    options?: TransactionOptions,
  ): Promise<T>
}

/** Tables of the families that have a PostgreSQL queue. `backend` has none: its queue is in memory. */
const QUEUE_TABLES = {
  static: "peephole_preview_queue",
  fullstack: "peephole_fullstack_queue",
} as const

const queueSql = (table: string): string => `
  SELECT
    count(*) FILTER (WHERE status = 'queued' AND available_at <= now()) AS queued,
    count(*) FILTER (WHERE status = 'queued' AND available_at > now()) AS delayed,
    count(*) FILTER (WHERE status = 'leased' AND lease_expires_at > now()) AS leased,
    count(*) FILTER (WHERE status = 'leased' AND lease_expires_at <= now()) AS expired,
    COALESCE(
      EXTRACT(EPOCH FROM (now() - min(
        CASE
          WHEN status = 'queued' AND available_at <= now() THEN available_at
          WHEN status = 'leased' AND lease_expires_at <= now() THEN lease_expires_at
        END
      )))::double precision,
      0
    ) AS oldest_age
  FROM ${table}
  WHERE status IN ('queued', 'leased')
`

const ACTIVE_LIST = ACTIVE_JOB_STATUSES.map((status) => `'${status}'`).join(
  ", ",
)

const EXECUTING_LIST = ACTIVE_JOB_STATUSES.filter(
  (status) => status !== "queued",
)
  .map((status) => `'${status}'`)
  .join(", ")

/** The exact statements, in order. Exported so a test can hold them to the read-only allowlist. */
export const SHARED_STATE_STATEMENTS = {
  setup: [
    // one snapshot for every statement: under READ COMMITTED each statement would see its own
    "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY",
    // names this session in pg_stat_activity for the length of the transaction only, so it can
    // be told from the product's own sessions (the product never sets an application name)
    `SET LOCAL application_name = '${SHARED_APPLICATION_NAME}'`,
    `SET LOCAL statement_timeout = ${String(SHARED_STATEMENT_TIMEOUT_MS)}`,
    `SET LOCAL lock_timeout = ${String(SHARED_LOCK_TIMEOUT_MS)}`,
    `SET LOCAL idle_in_transaction_session_timeout = ${String(SHARED_IDLE_IN_TRANSACTION_TIMEOUT_MS)}`,
  ],
  staticQueue: queueSql(QUEUE_TABLES.static),
  fullstackQueue: queueSql(QUEUE_TABLES.fullstack),
  activeJobs: `
    SELECT status, count(*) AS n
    FROM peephole_preview_jobs
    WHERE status IN (${ACTIVE_LIST})
    GROUP BY status
  `,
  duplicates: `
    SELECT
      COALESCE(sum(n - 1), 0) AS duplicate_jobs,
      count(*) AS duplicate_keys
    FROM (
      SELECT cache_key, count(*) AS n
      FROM peephole_preview_jobs
      WHERE status IN (${ACTIVE_LIST})
      GROUP BY cache_key
      HAVING count(*) > 1
    ) AS shared
  `,
  // jobs that really run: past queued. A key with n such jobs has n-1 duplicated executions.
  executingDuplicates: `
    SELECT
      COALESCE(sum(n - 1), 0) AS duplicate_jobs,
      count(*) AS duplicate_keys
    FROM (
      SELECT cache_key, count(*) AS n
      FROM peephole_preview_jobs
      WHERE status IN (${EXECUTING_LIST})
      GROUP BY cache_key
      HAVING count(*) > 1
    ) AS executing
  `,
  // Singleflight holds back a runnable queued row while a sibling (same valid cache key) is leased,
  // live or expired-not-yet-recovered. Only the static queue has the feature.
  blockedSameKey: `
    SELECT count(*) AS blocked
    FROM peephole_preview_queue AS queued
    WHERE queued.status = 'queued'
      AND queued.available_at <= now()
      AND queued.payload->>'cacheKey' ~ '^[0-9a-f]{64}$'
      AND EXISTS (
        SELECT 1
        FROM peephole_preview_queue AS sibling
        WHERE sibling.job_id <> queued.job_id
          AND sibling.status = 'leased'
          AND sibling.payload->>'cacheKey' = queued.payload->>'cacheKey'
      )
  `,
  perRequester: `
    SELECT COALESCE(max(n), 0) AS max_active
    FROM (
      SELECT requester_id, count(*) AS n
      FROM peephole_preview_jobs
      WHERE status IN (${ACTIVE_LIST})
      GROUP BY requester_id
    ) AS per_requester
  `,
  artifactCache: `
    SELECT
      count(*) FILTER (WHERE expires_at > now()) AS live,
      count(*) FILTER (WHERE expires_at <= now()) AS expired
    FROM peephole_preview_artifacts
  `,
} as const

export interface QueueFacts {
  readonly queued: number
  readonly delayed: number
  readonly leased: number
  readonly expired: number
  readonly oldestAgeSeconds: number
}

export interface SharedStateFacts {
  readonly queues: Readonly<Record<keyof typeof QUEUE_TABLES, QueueFacts>>
  readonly activeByStatus: Readonly<Record<string, number>>
  readonly duplicateJobs: number
  readonly duplicateKeys: number
  readonly executingDuplicateJobs: number
  readonly executingDuplicateKeys: number
  readonly queueBlockedSameKey: number
  readonly maxActivePerRequester: number
  readonly cacheEntries: number
  readonly cacheExpiredUnpurged: number
}

/** A non-negative finite number from a driver value (pg returns count(*) as a string). */
function count(value: unknown): number {
  const n = typeof value === "string" ? Number(value) : value
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0)
    throw new Error("METRICS_SHARED_STATE_VALUE")
  return n
}

function oneRow(rows: readonly unknown[]): Record<string, unknown> {
  const row = rows[0]
  if (rows.length !== 1 || typeof row !== "object" || row === null)
    throw new Error("METRICS_SHARED_STATE_ROW")
  return row as Record<string, unknown>
}

function queueFacts(rows: readonly unknown[]): QueueFacts {
  const row = oneRow(rows)
  return {
    queued: count(row.queued),
    delayed: count(row.delayed),
    leased: count(row.leased),
    expired: count(row.expired),
    oldestAgeSeconds: count(row.oldest_age),
  }
}

/** Reads every fact in one READ ONLY transaction: a consistent snapshot, or an error. */
export async function readSharedState(
  reader: SharedStateReader,
  now: () => number = () => performance.now(),
  signal?: AbortSignal,
  singleflight = false,
): Promise<SharedStateFacts> {
  return reader.transaction(
    async (rawClient) => {
      const startedAt = now()
      // past the budget the transaction is abandoned (rolled back, connection released)
      const client: SqlExecutor = {
        query: (text, values) => {
          if (now() - startedAt > SHARED_TRANSACTION_BUDGET_MS)
            return Promise.reject(new Error("METRICS_SHARED_STATE_BUDGET"))
          return rawClient.query(text, values)
        },
      }
      for (const statement of SHARED_STATE_STATEMENTS.setup)
        await client.query(statement)
      const staticQueue = queueFacts(
        (await client.query(SHARED_STATE_STATEMENTS.staticQueue)).rows,
      )
      const fullstackQueue = queueFacts(
        (await client.query(SHARED_STATE_STATEMENTS.fullstackQueue)).rows,
      )
      const active: Record<string, number> = {}
      for (const status of ACTIVE_JOB_STATUSES) active[status] = 0
      for (const row of (await client.query(SHARED_STATE_STATEMENTS.activeJobs))
        .rows as Array<Record<string, unknown>>) {
        const status = row.status
        if (
          typeof status === "string" &&
          (ACTIVE_JOB_STATUSES as readonly string[]).includes(status)
        )
          active[status] = count(row.n)
      }
      const duplicates = oneRow(
        (await client.query(SHARED_STATE_STATEMENTS.duplicates)).rows,
      )
      const executing = oneRow(
        (await client.query(SHARED_STATE_STATEMENTS.executingDuplicates)).rows,
      )
      // off: nothing is ever held back, so the answer is 0 without asking (and without a statement)
      const blocked = singleflight
        ? oneRow(
            (await client.query(SHARED_STATE_STATEMENTS.blockedSameKey)).rows,
          ).blocked
        : 0
      const perRequester = oneRow(
        (await client.query(SHARED_STATE_STATEMENTS.perRequester)).rows,
      )
      const cache = oneRow(
        (await client.query(SHARED_STATE_STATEMENTS.artifactCache)).rows,
      )
      return {
        queues: { static: staticQueue, fullstack: fullstackQueue },
        activeByStatus: active,
        duplicateJobs: count(duplicates.duplicate_jobs),
        duplicateKeys: count(duplicates.duplicate_keys),
        executingDuplicateJobs: count(executing.duplicate_jobs),
        executingDuplicateKeys: count(executing.duplicate_keys),
        queueBlockedSameKey: count(blocked),
        maxActivePerRequester: count(perRequester.max_active),
        cacheEntries: count(cache.live),
        cacheExpiredUnpurged: count(cache.expired),
      }
    },
    { signal, abortAfterMs: SHARED_TRANSACTION_ABORT_MS },
  )
}

export function sharedStateGauges(facts: SharedStateFacts): GaugeValue[] {
  const out: GaugeValue[] = []
  for (const family of ["static", "fullstack"] as const) {
    const queue = facts.queues[family]
    for (const state of QUEUE_STATES)
      out.push({
        name: SHARED.queueDepth,
        labels: { family, state },
        value: queue[state],
      })
    out.push({
      name: SHARED.queueOldestAge,
      labels: { family },
      value: queue.oldestAgeSeconds,
    })
    out.push({
      name: SHARED.queueExpiredLeases,
      labels: { family },
      value: queue.expired,
    })
  }
  for (const status of ACTIVE_JOB_STATUSES)
    out.push({
      name: SHARED.jobsActive,
      labels: { status },
      value: facts.activeByStatus[status] ?? 0,
    })
  out.push(
    { name: SHARED.duplicateJobs, value: facts.duplicateJobs },
    { name: SHARED.duplicateKeys, value: facts.duplicateKeys },
    {
      name: SHARED.executingDuplicateJobs,
      value: facts.executingDuplicateJobs,
    },
    {
      name: SHARED.executingDuplicateKeys,
      value: facts.executingDuplicateKeys,
    },
    { name: SHARED.queueBlockedSameKey, value: facts.queueBlockedSameKey },
    { name: SHARED.maxPerRequester, value: facts.maxActivePerRequester },
    { name: SHARED.cacheEntries, value: facts.cacheEntries },
    { name: SHARED.cacheExpiredUnpurged, value: facts.cacheExpiredUnpurged },
  )
  return out
}

/** Every gauge this collector can set, including the family that has no PostgreSQL queue. */
function ownedSeries(): Array<{
  name: string
  labels?: Record<string, string>
}> {
  const owned: Array<{ name: string; labels?: Record<string, string> }> = []
  for (const family of QUEUE_FAMILIES as readonly QueueFamily[]) {
    for (const state of QUEUE_STATES)
      owned.push({ name: SHARED.queueDepth, labels: { family, state } })
    owned.push({ name: SHARED.queueOldestAge, labels: { family } })
    owned.push({ name: SHARED.queueExpiredLeases, labels: { family } })
  }
  for (const status of ACTIVE_JOB_STATUSES)
    owned.push({ name: SHARED.jobsActive, labels: { status } })
  for (const name of [
    SHARED.duplicateJobs,
    SHARED.duplicateKeys,
    SHARED.executingDuplicateJobs,
    SHARED.executingDuplicateKeys,
    SHARED.queueBlockedSameKey,
    SHARED.maxPerRequester,
    SHARED.cacheEntries,
    SHARED.cacheExpiredUnpurged,
  ])
    owned.push({ name })
  return owned
}

export function createSharedStateCollector(
  reader: SharedStateReader,
  timing: { intervalMs?: number; timeoutMs?: number } = {},
  options: { singleflight?: boolean } = {},
): CollectorDefinition<SharedStateFacts> {
  return {
    name: "shared_db",
    intervalMs: timing.intervalMs ?? 15_000,
    timeoutMs: timing.timeoutMs ?? 10_000,
    collect: (signal) =>
      readSharedState(reader, undefined, signal, options.singleflight === true),
    toGauges: sharedStateGauges,
    owned: ownedSeries(),
  }
}
