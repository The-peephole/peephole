/**
 * Contract of the Singleflight claim on the static job queue (docs/SINGLEFLIGHT_DESIGN.md 5.1-5.3).
 * Pure helpers and names only; the SQL that uses them is in queue.ts (lease arbitration) and in
 * migrations/006_queue_singleflight_claim.sql.
 */

/** Name of the partial unique index: at most one leased row may claim a cache key. */
export const SINGLEFLIGHT_CLAIM_INDEX =
  "peephole_preview_queue_singleflight_claim"

/** A cache key is the lowercase hex SHA-256 of the build inputs (core/preview/buildPlan.ts createBuildCacheKey). */
export const SINGLEFLIGHT_KEY_PATTERN = /^[0-9a-f]{64}$/

/**
 * The value a lease may claim for a queue payload: its cache key when it has the exact expected shape, otherwise
 * undefined. A payload without a usable key is never claimed and never constrained: it behaves as before the feature.
 */
export function claimableCacheKey(payload: unknown): string | undefined {
  if (payload === null || typeof payload !== "object") return undefined
  const value = (payload as { cacheKey?: unknown }).cacheKey
  return typeof value === "string" && SINGLEFLIGHT_KEY_PATTERN.test(value)
    ? value
    : undefined
}

/**
 * True only for a unique violation of the Singleflight claim index. Any other error, including another
 * unique violation, is not a lost claim race and must propagate.
 */
export function isSingleflightClaimConflict(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false
  const { code, constraint } = error as { code?: unknown; constraint?: unknown }
  return code === "23505" && constraint === SINGLEFLIGHT_CLAIM_INDEX
}
