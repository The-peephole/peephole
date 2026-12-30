import type { QueryResultRow } from "pg"

import type { QueuedPreviewJob } from "../../../types/preview"
import type {
  PreviewQueue,
  PreviewQueueConsumer,
  PreviewQueueLease,
} from "../ports"
import type { PostgresDatabase } from "./database"

interface QueueRow extends QueryResultRow {
  payload: QueuedPreviewJob
  attempts: number
  /** float8 from the database (a number), null when it cannot be derived. */
  queue_wait_ms: number | null
}

export class PostgresPreviewQueue
  implements PreviewQueue, PreviewQueueConsumer
{
  constructor(private readonly database: PostgresDatabase) {}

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
    const result = await this.database.query<QueueRow>(
      `
        WITH lease_clock AS (
          SELECT GREATEST($2::timestamptz, clock_timestamp()) AS lease_now
        ), candidate AS (
          SELECT queue.job_id, lease_clock.lease_now,
            CASE queue.status
              WHEN 'queued' THEN queue.available_at
              ELSE queue.lease_expires_at
            END AS runnable_since
          FROM peephole_preview_queue AS queue
          CROSS JOIN lease_clock
          WHERE (
            queue.status = 'queued'
            AND queue.available_at <= lease_clock.lease_now
          ) OR (
            queue.status = 'leased'
            AND queue.lease_expires_at <= lease_clock.lease_now
          )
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
            updated_at = candidate.lease_now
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
      `,
      [workerId, now, leaseMs],
    )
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
