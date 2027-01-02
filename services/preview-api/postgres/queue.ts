import type { QueryResultRow } from "pg"

import type { QueuedPreviewJob } from "../../../types/preview"
import type {
  PreviewQueue,
  PreviewQueueConsumer,
  PreviewQueueLease,
} from "../ports"
import type { PostgresDatabase } from "./database"
import { isSingleflightClaimConflict } from "./singleflight"

interface QueueRow extends QueryResultRow {
  payload: QueuedPreviewJob
  attempts: number
  /** float8 from the database (a number), null when it cannot be derived. */
  queue_wait_ms: number | null
}

export interface PostgresPreviewQueueOptions {
  /**
   * Singleflight lease arbitration (docs/SINGLEFLIGHT_DESIGN.md 5.2): at most one job per cache key holds a lease.
   * Off (default): the lease statement is exactly the one that existed before the feature and the claim column is
   * neither read nor written.
   */
  readonly singleflight?: boolean
}

/**
 * The lease statement. With `singleflight` off every inserted fragment is empty and the statement is the
 * pre-feature one (tests pin that, whitespace aside).
 *
 * With it on, a candidate row is skipped while a sibling (same cache key, other job) holds the key:
 *   - a LIVE leased sibling always holds it;
 *   - a queued candidate (a follower) is also held back by an EXPIRED leased sibling, so nobody overtakes a leader
 *     that has not been recovered yet (the expired row is itself a candidate and is recovered first);
 *   - an expired leased candidate (a recovery) is held back by an expired sibling only when that sibling holds
 *     the claim, so two expired legacy rows cannot block each other forever.
 * The lease then records the claim; the partial unique index arbitrates two workers that choose two siblings at the
 * same instant (one UPDATE fails with a unique violation of that index, see lease()). A payload without a
 * well-formed cache key is never held back and never claims.
 */
function leaseStatement(singleflight: boolean): string {
  const claimSelect = singleflight
    ? `,
            CASE
              WHEN queue.payload->>'cacheKey' ~ '^[0-9a-f]{64}$'
              THEN queue.payload->>'cacheKey'
            END AS claim_key`
    : ""
  const siblingFilter = singleflight
    ? `
          AND NOT (
            queue.payload->>'cacheKey' ~ '^[0-9a-f]{64}$'
            AND EXISTS (
              SELECT 1
              FROM peephole_preview_queue AS sibling
              WHERE sibling.job_id <> queue.job_id
                AND sibling.status = 'leased'
                AND sibling.payload->>'cacheKey' = queue.payload->>'cacheKey'
                AND (
                  sibling.lease_expires_at > lease_clock.lease_now
                  OR queue.status = 'queued'
                  OR sibling.singleflight_key = queue.payload->>'cacheKey'
                )
            )
          )`
    : ""
  // the runnable condition: unchanged text when off; parenthesised as a whole when a further AND follows
  const runnable = singleflight
    ? `(
            (
              queue.status = 'queued'
              AND queue.available_at <= lease_clock.lease_now
            ) OR (
              queue.status = 'leased'
              AND queue.lease_expires_at <= lease_clock.lease_now
            )
          )`
    : `(
            queue.status = 'queued'
            AND queue.available_at <= lease_clock.lease_now
          ) OR (
            queue.status = 'leased'
            AND queue.lease_expires_at <= lease_clock.lease_now
          )`
  const claimSet = singleflight
    ? `,
            singleflight_key = candidate.claim_key`
    : ""
  return `
        WITH lease_clock AS (
          SELECT GREATEST($2::timestamptz, clock_timestamp()) AS lease_now
        ), candidate AS (
          SELECT queue.job_id, lease_clock.lease_now,
            CASE queue.status
              WHEN 'queued' THEN queue.available_at
              ELSE queue.lease_expires_at
            END AS runnable_since${claimSelect}
          FROM peephole_preview_queue AS queue
          CROSS JOIN lease_clock
          WHERE ${runnable}${siblingFilter}
          ORDER BY queue.available_at ASC, queue.created_at ASC
          FOR UPDATE OF queue SKIP LOCKED
          LIMIT 1
        )
        UPDATE peephole_preview_queue AS queue
        SET status = 'leased',
            lease_owner = $1,
            lease_expires_at = candidate.lease_now
              + ($3::double precision * interval '1 millisecond'),
            attempts = queue.attempts + 1,
            updated_at = candidate.lease_now${claimSet}
        FROM candidate
        WHERE queue.job_id = candidate.job_id
        RETURNING queue.payload, queue.attempts,
          -- Measured on the database clock only: lease_now may be the worker's
          -- (possibly skewed) clock, which must not inflate the metric.
          -- GREATEST ignores NULL (it would answer 0), so test for it first.
          CASE
            WHEN candidate.runnable_since IS NULL THEN NULL
            ELSE GREATEST(
              0,
              EXTRACT(
                EPOCH FROM (clock_timestamp() - candidate.runnable_since)
              ) * 1000
            )::double precision
          END AS queue_wait_ms
      `
}

export const LEASE_STATEMENT_FOR_TESTS = leaseStatement

export class PostgresPreviewQueue
  implements PreviewQueue, PreviewQueueConsumer
{
  private readonly leaseText: string
  private readonly singleflight: boolean

  constructor(
    private readonly database: PostgresDatabase,
    options: PostgresPreviewQueueOptions = {},
  ) {
    this.singleflight = options.singleflight === true
    this.leaseText = leaseStatement(this.singleflight)
  }

  async enqueue(job: QueuedPreviewJob): Promise<void> {
    await this.database.query(
      `
        INSERT INTO peephole_preview_queue (
          job_id, payload, status, available_at, attempts, created_at, updated_at
        ) VALUES ($1, $2::jsonb, 'queued', now(), 0, now(), now())
        ON CONFLICT (job_id) DO NOTHING
      `,
      [job.jobId, JSON.stringify(job)],
    )
  }

  async cancel(jobId: string): Promise<void> {
    await this.database.query(
      `
        UPDATE peephole_preview_queue
        SET status = 'cancelled',
            lease_owner = NULL,
            lease_expires_at = NULL,
            updated_at = now()
        WHERE job_id = $1 AND status <> 'cancelled'
      `,
      [jobId],
    )
  }

  async lease(
    workerId: string,
    now: Date,
    leaseMs: number,
  ): Promise<PreviewQueueLease | null> {
    validateWorkerLease(workerId, leaseMs)
    const run = () =>
      this.database.query<QueueRow>(this.leaseText, [workerId, now, leaseMs])
    let result
    try {
      result = await run()
    } catch (error) {
      if (!this.singleflight || !isSingleflightClaimConflict(error)) throw error
      // Lost a race for a cache key against another worker's lease: the winner is committed now, so one
      // new look skips that key. A second loss (yet another racer) is simply "nothing to lease now".
      try {
        result = await run()
      } catch (second) {
        if (!isSingleflightClaimConflict(second)) throw second
        return null
      }
    }
    const row = result.rows[0]

    if (!row) return null
    const lease: PreviewQueueLease = {
      job: structuredClone(row.payload),
      attempts: row.attempts,
    }
    const wait = row.queue_wait_ms
    if (typeof wait === "number" && Number.isFinite(wait) && wait >= 0) {
      lease.queueWaitMs = wait
    }
    return lease
  }

  async acknowledge(
    jobId: string,
    workerId: string,
    attempt: number,
  ): Promise<boolean> {
    const result = await this.database.query(
      `
        DELETE FROM peephole_preview_queue
        WHERE job_id = $1 AND status = 'leased' AND lease_owner = $2 AND attempts = $3
          AND lease_expires_at > clock_timestamp()
      `,
      [jobId, workerId, attempt],
    )
    return result.rowCount === 1
  }

  async release(
    jobId: string,
    workerId: string,
    availableAt: Date,
    attempt: number,
  ): Promise<boolean> {
    const result = await this.database.query(
      `
        UPDATE peephole_preview_queue
        SET status = 'queued',
            available_at = $3,
            lease_owner = NULL,
            lease_expires_at = NULL,
            updated_at = now()
        WHERE job_id = $1 AND status = 'leased' AND lease_owner = $2 AND attempts = $4
          AND lease_expires_at > clock_timestamp()
      `,
      [jobId, workerId, availableAt, attempt],
    )
    return result.rowCount === 1
  }

  async renew(
    jobId: string,
    workerId: string,
    attempt: number,
    leaseMs: number,
  ): Promise<boolean> {
    validateWorkerLease(workerId, leaseMs)
    const result = await this.database.query(
      `
      UPDATE peephole_preview_queue
      SET lease_expires_at = clock_timestamp() + ($4::double precision * interval '1 millisecond'), updated_at = clock_timestamp()
      WHERE job_id = $1 AND status = 'leased' AND lease_owner = $2 AND attempts = $3
        AND lease_expires_at > clock_timestamp()
    `,
      [jobId, workerId, attempt, leaseMs],
    )
    return result.rowCount === 1
  }
}

function validateWorkerLease(workerId: string, leaseMs: number): void {
  if (!/^[a-z\d][a-z\d._-]{0,127}$/i.test(workerId)) {
    throw new Error("Preview worker id is invalid.")
  }

  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1_000 || leaseMs > 900_000) {
    throw new Error("Preview queue lease must be between 1 and 900 seconds.")
  }
}
