import type { QueryResultRow } from "pg"

import type { PreviewArtifactCache } from "../ports"
import type { PostgresDatabase } from "./database"

interface ArtifactRow extends QueryResultRow {
  artifact_id: string
  expires_at: Date | string
}

export interface ArtifactCachePurgeOptions {
  /** Rows expired for at least this long are removable. Absorbs clock skew. */
  graceMs?: number
  /** Rows deleted per statement. */
  batchSize?: number
  /** Statements per call, so one maintenance tick does bounded work. */
  maxBatches?: number
  now?: () => Date
}

export const DEFAULT_CACHE_PURGE_GRACE_MS = 60 * 60 * 1000
const DEFAULT_PURGE_BATCH_SIZE = 500
const DEFAULT_PURGE_MAX_BATCHES = 20

/**
 * Deletes cache rows that expired at least `graceMs` ago, in bounded batches.
 * Only the cache_key -> artifact mapping is removed; artifact files and the
 * production artifact rows are owned by the artifact host reaper. A row is
 * never needed after it expires (`get` already ignores it), so removing it is
 * invisible to lookups; the grace period only absorbs clock skew.
 */
export async function purgeExpiredPreviewArtifacts(
  cache: Pick<PostgresPreviewArtifactCache, "deleteExpiredBatch">,
  options: ArtifactCachePurgeOptions = {},
): Promise<number> {
  const graceMs = validInteger(options.graceMs, DEFAULT_CACHE_PURGE_GRACE_MS, 0)
  const batchSize = validInteger(options.batchSize, DEFAULT_PURGE_BATCH_SIZE, 1)
  const maxBatches = validInteger(
    options.maxBatches,
    DEFAULT_PURGE_MAX_BATCHES,
    1,
  )
  const cutoff = new Date(
    (options.now ?? (() => new Date()))().getTime() - graceMs,
  )
  let total = 0
  for (let batch = 0; batch < maxBatches; batch += 1) {
    const deleted = await cache.deleteExpiredBatch(cutoff, batchSize)
    total += deleted
    if (deleted < batchSize) break
  }
  return total
}

/**
 * Maintenance entry point: never throws and never logs the original error
 * (driver messages can carry connection strings, hosts or SQL). Only a short
 * error code, when the driver provides one, is reported; the next tick retries.
 */
export async function runArtifactCachePurge(
  cache: Pick<PostgresPreviewArtifactCache, "deleteExpiredBatch">,
  log: (line: string) => void = (line) => console.error(line),
  options: ArtifactCachePurgeOptions = {},
): Promise<number> {
  try {
    return await purgeExpiredPreviewArtifacts(cache, options)
  } catch (error) {
    try {
      log(
        `[peephole] artifact cache purge failed (code=${safeErrorCode(error)}); will retry`,
      )
    } catch {
      // logging must never affect maintenance
    }
    return 0
  }
}

function safeErrorCode(error: unknown): string {
  try {
    const code =
      error !== null && typeof error === "object"
        ? (error as { code?: unknown }).code
        : undefined
    return typeof code === "string" && /^[A-Z0-9_]{1,32}$/.test(code)
      ? code
      : "UNKNOWN"
  } catch {
    return "UNKNOWN"
  }
}

function validInteger(
  value: number | undefined,
  fallback: number,
  min: number,
) {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= min
    ? value
    : fallback
}

export class PostgresPreviewArtifactCache implements PreviewArtifactCache {
  constructor(private readonly database: PostgresDatabase) {}

  async get(
    cacheKey: string,
    now: Date,
  ): Promise<{ artifactId: string; expiresAt: Date } | null> {
    const result = await this.database.query<ArtifactRow>(
      `
        SELECT artifact_id, expires_at
        FROM peephole_preview_artifacts
        WHERE cache_key = $1 AND expires_at > $2
      `,
      [cacheKey, now],
    )
    const row = result.rows[0]

    return row
      ? { artifactId: row.artifact_id, expiresAt: new Date(row.expires_at) }
      : null
  }

  /**
   * Publishes the artifact of a finished build for a cache key. An existing entry is replaced only by one that
   * expires at the same time or later: the later build wins, and a build that finished earlier (a worker that
   * lost its lease and published late, a slow retry) can never put its older mapping over a newer one. The
   * comparison is one statement on the row, so there is no read-then-write gap.
   */
  async put(
    cacheKey: string,
    artifactId: string,
    expiresAt: Date,
  ): Promise<void> {
    await this.database.query(
      `
        INSERT INTO peephole_preview_artifacts (
          cache_key, artifact_id, expires_at, updated_at
        ) VALUES ($1, $2, $3, now())
        ON CONFLICT (cache_key) DO UPDATE
        SET artifact_id = EXCLUDED.artifact_id,
            expires_at = EXCLUDED.expires_at,
            updated_at = now()
        WHERE peephole_preview_artifacts.expires_at <= EXCLUDED.expires_at
      `,
      [cacheKey, artifactId, expiresAt],
    )
  }

  /**
   * Deletes up to `limit` rows with `expires_at <= cutoff`. Rows locked by a
   * concurrent put() are skipped (that put is refreshing them), and the
   * expiry is re-checked on the row version that is actually deleted, so a
   * refreshed row can never be removed. Returns the number of rows deleted.
   */
  async deleteExpiredBatch(cutoff: Date, limit: number): Promise<number> {
    const result = await this.database.query(
      `
        DELETE FROM peephole_preview_artifacts
        WHERE cache_key IN (
          SELECT cache_key
          FROM peephole_preview_artifacts
          WHERE expires_at <= $1
          ORDER BY expires_at ASC
          LIMIT $2
          FOR UPDATE SKIP LOCKED
        ) AND expires_at <= $1
      `,
      [cutoff, limit],
    )
    return result.rowCount ?? 0
  }
}
