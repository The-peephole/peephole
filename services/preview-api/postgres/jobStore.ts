import type { QueryResultRow } from "pg"

import {
  notifyTerminal,
  terminalTransitionOf,
  type PreviewJobStore,
  type PreviewJobTerminalObserver,
  type PreviewJobUpdateOptions,
  type StoredPreviewJob,
} from "../ports"
import { LeaseLostError, PreviewControlError } from "../errors"
import { upsertArtifactMapping } from "./artifactCache"
import type { PostgresDatabase, SqlExecutor } from "./database"

interface PreviewJobRow extends QueryResultRow {
  id: string
  requester_id: string
  idempotency_key: string
  request_fingerprint: string
  repository: StoredPreviewJob["repository"]
  plan: StoredPreviewJob["plan"]
  cache_key: string
  cache_status: StoredPreviewJob["cacheStatus"]
  status: StoredPreviewJob["status"]
  artifact: StoredPreviewJob["artifact"]
  error_code: StoredPreviewJob["errorCode"]
  error_message: string | null
  created_at: Date | string
  updated_at: Date | string
  expires_at: Date | string
  /** Only on the RETURNING of a terminal update; database clock, ms. */
  terminal_elapsed_ms?: number | null
}

const SELECT_JOB = `
  SELECT id, requester_id, idempotency_key, request_fingerprint,
         repository, plan, cache_key, cache_status, status, artifact,
         error_code, error_message, created_at, updated_at, expires_at
  FROM peephole_preview_jobs
`

export interface PostgresPreviewJobStoreOptions {
  /**
   * Publish the cache mapping of a finished build in the same transaction as the job's `ready` transition
   * (`update` option `publishMapping`). Only for a composition whose artifact cache is the PostgreSQL one in
   * the same database (see compose.ts); the job and its mapping then appear together or not at all.
   */
  readonly publishMappingAtomically?: boolean
}

/**
 * Lock order of every transaction that takes more than one of these rows, so no two can wait on each other:
 *   1. the job's queue row (FOR SHARE, the lease fence),
 *   2. the job row (FOR UPDATE),
 *   3. the artifact mapping row (upsert).
 * Other paths lock at most one of them, or create new rows (admission inserts the job, then its own new queue row).
 */
const LEASE_FENCE_SQL = `
  SELECT 1
  FROM peephole_preview_queue
  WHERE job_id = $1
    AND status = 'leased'
    AND lease_owner = $2
    AND attempts = $3
    AND lease_expires_at > clock_timestamp()
  FOR SHARE
`

export class PostgresPreviewJobStore implements PreviewJobStore {
  readonly atomicMappingPublish: boolean

  constructor(
    private readonly database: PostgresDatabase,
    options: PostgresPreviewJobStoreOptions = {},
  ) {
    this.atomicMappingPublish = options.publishMappingAtomically === true
  }

  async get(jobId: string): Promise<StoredPreviewJob | null> {
    const result = await this.database.query<PreviewJobRow>(
      `${SELECT_JOB} WHERE id = $1`,
      [jobId],
    )
    return result.rows[0] ? toStoredJob(result.rows[0]) : null
  }

  async getByIdempotencyKey(
    requesterId: string,
    idempotencyKey: string,
  ): Promise<{
    requestFingerprint: string
    job: StoredPreviewJob
  } | null> {
    const result = await this.database.query<PreviewJobRow>(
      `${SELECT_JOB} WHERE requester_id = $1 AND idempotency_key = $2`,
      [requesterId, idempotencyKey],
    )
    const row = result.rows[0]

    return row
      ? { requestFingerprint: row.request_fingerprint, job: toStoredJob(row) }
      : null
  }

  async createOrGet(input: {
    requesterId: string
    idempotencyKey: string
    requestFingerprint: string
    job: StoredPreviewJob
  }): Promise<{ created: boolean; job: StoredPreviewJob; enqueued?: boolean }> {
    return this.database.transaction(async (client) => {
      const inserted = await client.query<PreviewJobRow>(
        `
          INSERT INTO peephole_preview_jobs (
            id, requester_id, idempotency_key, request_fingerprint,
            repository, plan, cache_key, cache_status, status, artifact,
            error_code, error_message, created_at, updated_at, expires_at
          ) VALUES (
            $1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9,
            $10::jsonb, $11, $12, $13, $14, $15
          )
          ON CONFLICT (requester_id, idempotency_key) DO NOTHING
          RETURNING *
        `,
        jobValues(input),
      )
      const insertedRow = inserted.rows[0]

      if (insertedRow) {
        const job = toStoredJob(insertedRow)
        const enqueued = job.status === "queued"
        if (enqueued) {
          // Admission and delivery commit together, including after an API crash.
          await client.query(
            `
            INSERT INTO peephole_preview_queue (
              job_id, payload, status, available_at, attempts, created_at, updated_at
            ) VALUES ($1, $2::jsonb, 'queued', now(), 0, now(), now())
          `,
            [
              job.id,
              JSON.stringify({
                jobId: job.id,
                repository: job.repository,
                plan: job.plan,
                cacheKey: job.cacheKey,
              }),
            ],
          )
        }
        return { created: true, job, enqueued }
      }

      const existing = await client.query<PreviewJobRow>(
        `${SELECT_JOB} WHERE requester_id = $1 AND idempotency_key = $2 FOR UPDATE`,
        [input.requesterId, input.idempotencyKey],
      )
      const existingRow = existing.rows[0]

      if (!existingRow) {
        throw new PreviewControlError(
          "INTERNAL_ERROR",
          "Preview job persistence is inconsistent.",
          500,
        )
      }

      if (existingRow.request_fingerprint !== input.requestFingerprint) {
        throw new PreviewControlError(
          "CONFLICT",
          "The idempotency key was already used for a different request.",
          409,
        )
      }

      return { created: false, job: toStoredJob(existingRow) }
    })
  }

  async update(
    jobId: string,
    update: (current: StoredPreviewJob) => StoredPreviewJob,
    onTerminal?: PreviewJobTerminalObserver,
    options: PreviewJobUpdateOptions = {},
  ): Promise<StoredPreviewJob> {
    let observed:
      { result: "ready" | "failed"; elapsedMs: number | undefined } | undefined
    const stored = await this.database.transaction(async (client) => {
      observed = undefined
      if (options.fence) {
        // FOR SHARE on the queue row: a recovery (UPDATE of that row) waits until this transaction ends, so
        // either it comes first and this check fails, or this change comes first and the recovery then sees it.
        const held = await client.query(LEASE_FENCE_SQL, [
          jobId,
          options.fence.workerId,
          options.fence.attempt,
        ])
        if (held.rows.length === 0) throw new LeaseLostError()
      }
      const selected = await client.query<PreviewJobRow>(
        `${SELECT_JOB} WHERE id = $1 FOR UPDATE`,
        [jobId],
      )
      const current = selected.rows[0]

      if (!current) {
        throw new PreviewControlError(
          "NOT_FOUND",
          "Preview job not found.",
          404,
        )
      }

      const next = update(toStoredJob(current))
      assertImmutableIdentity(current, next)
      const result = terminalTransitionOf(current.status, next.status)
      // The duration is computed in the UPDATE only when someone observes it and
      // this update really finishes an active job; otherwise the statement is the
      // original one, with no extra expression and no clock read.
      const persisted = await persistUpdate(
        client,
        next,
        onTerminal !== undefined && result !== undefined,
      )
      if (result) {
        observed = { result, elapsedMs: persisted.elapsedMs }
      }
      // the mapping of the build is published with its ready transition, or neither happens (a failure here
      // rolls the whole transaction back, including the job's transition and, through it, the observation)
      if (
        options.publishMapping &&
        this.atomicMappingPublish &&
        next.status === "ready"
      ) {
        await upsertArtifactMapping(
          client,
          options.publishMapping.cacheKey,
          options.publishMapping.artifactId,
          options.publishMapping.expiresAt,
        )
      }
      return persisted.job
    })
    // only after the transaction committed: a rolled-back update is never observed
    if (observed) {
      const { result, elapsedMs } = observed
      notifyTerminal(
        onTerminal,
        elapsedMs === undefined ? { result } : { result, elapsedMs },
      )
    }
    return stored
  }
}

/**
 * RETURNING of a terminal update that is observed: the admission-to-terminal
 * time on the database clock only (the queue row was created with now() in the
 * admission transaction), taken in the statement that already runs. The raw
 * value is returned: a negative one (a clock that went back, a queue row from the
 * future) is not turned into 0 here, the caller treats it as unknown. NULL when
 * there is no queue row.
 */
const ELAPSED_RETURNING = `RETURNING *,
        (
          SELECT EXTRACT(EPOCH FROM (clock_timestamp() - queue.created_at)) * 1000
          FROM peephole_preview_queue AS queue
          WHERE queue.job_id = peephole_preview_jobs.id
        )::double precision AS terminal_elapsed_ms`

async function persistUpdate(
  client: SqlExecutor,
  job: StoredPreviewJob,
  measureElapsed: boolean,
): Promise<{ job: StoredPreviewJob; elapsedMs: number | undefined }> {
  const result = await client.query<PreviewJobRow>(
    `
      UPDATE peephole_preview_jobs
      SET repository = $2::jsonb,
          plan = $3::jsonb,
          cache_key = $4,
          cache_status = $5,
          status = $6,
          artifact = $7::jsonb,
          error_code = $8,
          error_message = $9,
          updated_at = $10,
          expires_at = $11
      WHERE id = $1
      ${measureElapsed ? ELAPSED_RETURNING : "RETURNING *"}
    `,
    [
      job.id,
      JSON.stringify(job.repository),
      JSON.stringify(job.plan),
      job.cacheKey,
      job.cacheStatus,
      job.status,
      job.artifact ? JSON.stringify(job.artifact) : null,
      job.errorCode,
      job.errorMessage,
      job.updatedAt,
      job.expiresAt,
    ],
  )
  const row = result.rows[0]

  if (!row) {
    throw new PreviewControlError(
      "INTERNAL_ERROR",
      "Preview job update was not persisted.",
      500,
    )
  }

  const elapsed = row.terminal_elapsed_ms
  return {
    job: toStoredJob(row),
    elapsedMs:
      typeof elapsed === "number" && Number.isFinite(elapsed) && elapsed >= 0
        ? elapsed
        : undefined,
  }
}

function jobValues(input: {
  requesterId: string
  idempotencyKey: string
  requestFingerprint: string
  job: StoredPreviewJob
}): readonly unknown[] {
  const { job } = input
  return [
    job.id,
    input.requesterId,
    input.idempotencyKey,
    input.requestFingerprint,
    JSON.stringify(job.repository),
    JSON.stringify(job.plan),
    job.cacheKey,
    job.cacheStatus,
    job.status,
    job.artifact ? JSON.stringify(job.artifact) : null,
    job.errorCode,
    job.errorMessage,
    job.createdAt,
    job.updatedAt,
    job.expiresAt,
  ]
}

function assertImmutableIdentity(
  current: PreviewJobRow,
  next: StoredPreviewJob,
): void {
  if (current.id !== next.id || current.requester_id !== next.requesterId) {
    throw new PreviewControlError(
      "INTERNAL_ERROR",
      "Preview job identity cannot be changed.",
      500,
    )
  }
}

function toStoredJob(row: PreviewJobRow): StoredPreviewJob {
  return structuredClone({
    id: row.id,
    requesterId: row.requester_id,
    repository: row.repository,
    plan: row.plan,
    cacheKey: row.cache_key,
    cacheStatus: row.cache_status,
    status: row.status,
    artifact: row.artifact,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
    expiresAt: toIsoString(row.expires_at),
  })
}

function toIsoString(value: Date | string): string {
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString()
}
