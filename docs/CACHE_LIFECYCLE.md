# Preview artifact cache lifecycle

Scope: the `peephole_preview_artifacts` table (`cache_key` -> `artifact_id`, `expires_at`). It maps a build cache key to an already published static artifact. It is not the artifact storage (files and `peephole_production_artifacts` rows are owned by `ArtifactHost.reap()`), nor the in-memory GitHub caches under `core/github/`.

## Policy (unchanged)
- `put` is called when a job becomes ready, with `expires_at = now + artifactTtlMs`, the same expiry as the artifact reference signed in that step.
- `get(cacheKey, now)` only returns rows with `expires_at > now`; a cache hit signs the cached artifact again with `min(cached expiry, now + artifactTtlMs)`.
- Because the signed expiry is registered in the production artifact row with `upsertMaxExpiry` (it only grows), the artifact host never reaps an artifact that an unexpired cache row points to. This invariant is what makes a hit safe; do not shorten production artifact expiry below the cache row expiry.

## What was missing
Expired rows were ignored on read but never deleted, so the table grew with every distinct cache key for the life of the database. Nothing else (capacity limit, new structure) is needed until the row count is shown to matter.

## Purge (this change)
- `purgeExpiredPreviewArtifacts(cache, { graceMs, batchSize, maxBatches })` runs in the production maintenance tick. It deletes rows expired for at least `graceMs` (default 1 h, absorbs clock skew), `batchSize` rows (default 500) per statement, at most `maxBatches` (default 20) statements per tick. A failure is logged without cache keys and retried on the next tick.
- Statement: `DELETE ... WHERE cache_key IN (SELECT ... WHERE expires_at <= cutoff ORDER BY expires_at LIMIT n FOR UPDATE SKIP LOCKED) AND expires_at <= cutoff`.
  - A row locked by a concurrent `put` is skipped; if the `put` commits first, the expiry is re-checked on the new row version, so a refreshed entry is never deleted.
  - A `put` that arrives after the delete inserts a new row (`ON CONFLICT` upsert).
  - Concurrent purgers lock disjoint rows and never delete the same row twice.
  - `get` cannot observe the deletion: it already ignores expired rows.
- Only the mapping rows are removed. No artifact file, production artifact row or job row is touched, and nothing here reads or logs repository content.

## Not covered
Capacity limit on live rows, purging `peephole_preview_jobs` / quota rows, and an artifact whose directory was lost from disk while its row is still live (the host would answer not found; the cache would still hit until expiry).

## Database cost (measured 2026-12-31, disposable PostgreSQL 18 test cluster, 200k expired + 20k live rows)
- The existing `peephole_preview_artifacts_expiry_idx` on `expires_at` is used: the batch picks rows with an ordered index scan, then deletes them by primary key. No new index is needed; the delete only maintains the two existing ones.
- One 500-row batch: about 2.6 ms and 3,500 buffer hits. Draining the whole 200k backlog took about 11 s over 400 statements (about 27 ms each).
- Bounded work per maintenance tick: at most 20 batches (10,000 rows), so a very large backlog is worked off over several ticks instead of one long statement.
- Steady state (nothing expired): one index probe. Immediately after a mass delete and before autovacuum, the first probe still walks dead index entries (41 ms for 200k just-deleted rows); later probes do not.
- `get()` is unaffected (primary key lookup plus the `expires_at` filter).
- Purge failures are logged as a fixed message plus a short error code only (`runArtifactCachePurge`); driver messages, SQL and stacks are never written.
