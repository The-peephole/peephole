# Singleflight for identical static builds: design (no product code in this change)

Status: **design only** (Draft). Supersedes the "Stage 2" sketch of `docs/P2D_INFLIGHT_BUILD_DEDUP_DESIGN.md` for the static job queue; Stage 1
(worker-start cache recheck, `docs/P2D_WORKER_CACHE_RECHECK.md`) is merged and is part of this design. Baseline evidence and its limits:
`docs/SINGLEFLIGHT_BASELINE_PLAN.md`, section 1 below.

## 0. Summary and recommendation

Problem: with two or more static workers, jobs with the **same cache key** that are leased at the same time each build (2 sandboxes, 2 installs, 2 builds,
2 artifacts); measured on the real host (W=2, same key, R=2: 2 builds overlapping for 1.31 s; see section 1).

Recommendation: **enforce "at most one live lease per cache key" inside the existing PostgreSQL queue** (option C below), and let the jobs that were held back
finish through the existing worker cache recheck. Concretely: a nullable `cache_key` column on `peephole_preview_queue`, a partial unique index
`(cache_key) WHERE status = 'leased'`, and a `NOT EXISTS` filter in the lease statement. Followers simply stay `queued`: they hold **no** worker slot, no sandbox and no
lease; when the leader's queue row is acknowledged (or its lease expires, or it is cancelled) the next same-key job is leased, finds the artifact in the cache and
completes in about one poll. No new table, no claim lifecycle, no new long-lived state, no new process-level state; one migration and one SQL change,
behind a default-off flag for the first rollout.

Not recommended: an in-process singleflight map (followers occupy slots, one process only), and the per-execution subscription model of the old Stage 2
(a new table, fan-out of phases and results to subscriber jobs, subscriber bookkeeping on every transition) unless measurements show that waiting followers
must also **share the leader's in-progress phase display** (they do not need to).

## 1. Current behaviour and evidence

### 1.1 Code facts (main `a2d091e`)
- **Admission** (`PreviewControlPlane.createInternal`) decides `hit`/`miss` once from completed builds (`artifactCache.get`); every miss gets its own job row and its own queue row
  (`PostgresPreviewJobStore.createOrGet`, one transaction). The queue payload carries `cacheKey`.
- **Queue** (`PostgresPreviewQueue`): `lease()` is one statement (`candidate` CTE with `FOR UPDATE SKIP LOCKED LIMIT 1`, then `UPDATE ... attempts = attempts + 1`); a lease lasts `leaseMs`
  (210 s default), the loop renews it every `leaseMs / 3` and aborts the job when the renewal is lost; an expired lease is leased again by any worker (recovery, `attempts > 1`);
  `acknowledge()` **deletes** the row after `worker.run()` returned (after the sandbox cleanup); a failed run is `release()`d with a delay; `attempts > maxAttempts (3)` abandons.
  Time is the database's (`GREATEST($2, clock_timestamp())`).
- **Worker** (`PreviewJobWorker.run`): `startWorkerJob` (queued -> fetching; a recovered partial job is failed `RUNNER_UNAVAILABLE`), then `completeFromCache` (Stage 1: the job is finished from a valid cache
  entry, artifact signed for **this** job id, no sandbox), then `sandbox.allocate`, pipeline, `complete()` (job `ready` + `artifactCache.put`), then cleanup in `finally`.
- **Worker concurrency**: `PEEPHOLE_WORKER_CONCURRENCY` 1-16 loops in one process; several processes are possible (PostgreSQL is the only shared state). `defaults: 1`.
- Other families (full-stack, backend) have their own queues; a full-stack preview's frontend build calls the same static control plane via `createForOrchestration`, so it benefits without sharing data.
- Artifact access is capability-by-artifact-id; job metadata is owner-only. Quota is consumed per `create()` before anything is shared.

### 1.2 Measured (real host, WSL2, gVisor; jobs inserted through the product store, **not the HTTP API**)
See `docs/SINGLEFLIGHT_BASELINE_PLAN.md` for scope. Pilot/diagnostic (one run each): W=1 same key R=2 -> 1 build + 1 reuse; W=2 same key R=2 -> 2 builds, 2 allocations, builds overlapping 1.31 s.
Official baseline (W=2, 5 independent fresh-server runs per scenario): **table in section 2** (filled from `P5-METRICS-BASELINE-W2`).
Limits: no HTTP admission (no `ready_hit`, no GitHub plan resolution); latency = DB submit to terminal observed by polling (100 ms); a ~10 s job is shorter than the 15 s collector interval,
so allocation/lease evidence comes from directories and the worker log; an intermittent leftover bundle seen once is unexplained and not reproduced.

## 2. Official baseline (pre-Singleflight, W=2)
Evidence: `C:devevidencepeepholeP5-METRICS-BASELINE-W2` (hash-listed; harness `ca00e40`, product code of main `a2d091e`). **Official** = 5 independent runs per scenario, each on a fresh W=2 server with its own cold cache keys; it is separate from the earlier one-run pilot/diagnostic figures. Raw values are in `aggregate.txt`; below: median (range).

| Scenario (W=2, cold) | jobs | builds | sandbox allocations | worker reuse | builds overlapped | scenario time s (DB submit -> all terminal) | max submit->terminal s | max queue wait s | server CPU s | system CPU s | peak leases/allocations | cleanup ok/failed | final reclamation |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A same key, R=2 | 2 (2-2) | **2** (2-2) | **2** (2-2) | 0 | 5 of 5 runs, 1.13-1.43 s | 10.8 (10.7-10.9) | 10.81 (10.72-10.86) | 0.83 (0.79-0.98) | 3.03 (2.88-3.07) | 22.1 (21.9-22.4) | 2 / 2 | 2 ok / 0 failed in every run | 5 of 5 clean |
| B same key, R=6 | 6 (6-6) | **2** (2-2) | **2** (2-2) | 4 (4-4) | 5 of 5 runs, 1.29-1.50 s | 12.9 (11.9-17.2) | 12.90 (11.85-17.15) | 12.8 (11.1-16.4) | 4.78 (4.40-7.73) | 25.1 (22.6-38.9) | 2 / 2 | 0 failed | 5 of 5 clean |
| C different keys, R=2 | 2 (2-2) | 2 (2-2) | 2 (2-2) | 0 | 5 of 5 runs, 1.19-1.49 s | 10.8 (10.4-15.4) | 10.80 (10.41-15.45) | 0.81 (0.76-0.97) | 3.24 (2.93-5.08) | 22.2 (21.6-31.0) | 2 / 2 | 0 failed | 5 of 5 clean |

Reading: in **A** and **B** the same cache key built **twice, concurrently, in every run** (5/5), although one build suffices; B shows that after the two leading builds the other four jobs complete from the cache
(4 reuses, about 1 s each after the first finishes), so the waste in B is bounded by W, not by R. **C** is the control: different keys legitimately build twice in parallel. Singleflight targets: A builds 2 -> 1, B builds 2 -> 1,
C unchanged (2), with C's time and CPU not worse than its range. Disk free during a run fell by about 2.7 GB in A/C (two sandbox images in use) and was restored afterwards in every run (final reclamation clean);
the smaller deltas in some runs come from the sampling moment, not from leftovers (directories were checked after the quiesce). The duplicate gauge read 1 (A), 5 (B) and 0 (C) as a lower bound of the real maximum.
Not measured: HTTP admission latency, GitHub plan resolution, `ready_hit`; percentiles are exact (load generator's own timings), not histogram estimates; n = 5 is a range, not a distribution.

## 3. Requirements
1. No duplicate build for the same cache key at the same time. 2. Different keys run in parallel unchanged. 3. A waiting job must not hold a worker slot.
4. Leader failure, timeout or crash: a follower takes over safely. 5. A leader that lost its lease must not have its result applied to anyone else's state.
6. Per-request cancellation, expiry, ownership and artifact access unchanged. 7. Security and reclamation contracts unchanged (sandbox, marker ownership, reapers).
8. Works with several processes. 9. Not more complex than needed; reuse Metrics.

## 4. Options compared

| | A. In-process singleflight (map key -> promise) | B. PostgreSQL claim (table or advisory lock) + deferral | **C. Queue-enforced single live lease per key** |
| --- | --- | --- | --- |
| Duplicate prevention | only inside one process | across processes | across processes, enforced by the database (unique index) |
| Follower holds a worker slot | **yes** (awaits the leader inside `run`) or needs a deferral protocol anyway | no, if deferred via queue release | **no** (follower is never leased) |
| Leader crash / lease expiry | in-process only; a crash loses everything | needs claim expiry + takeover + fencing generation | **free**: the queue's own lease expiry and recovery |
| Stale leader's effects | n/a | must fence claim release and results by generation | the existing attempt/lease fencing (renew lost -> abort, `complete()` needs status `publishing`, a recovered partial job is failed) |
| New state | none | new table (or held DB connections for advisory locks: one per build from a small pool) | one column + one partial index on the existing table |
| Attempts/abandon interaction | none | a deferred job would consume an attempt unless the queue learns `defer()` | none (followers are not leased) |
| Cancellation | awaiting follower must notice | follower deferral loop must notice | followers are ordinary queued rows: `cancel()` works as today |
| Follower latency after leader | immediate | next poll | next poll (about 1 s) |
| Complexity | low, but does not meet requirements 3 and 8 | medium-high | **low-medium** |
| Rolling upgrade | n/a | old workers ignore claims | old workers ignore the column; rows written without `cache_key` are simply not constrained |

Advisory locks (B without a table) were rejected: they are bound to a held connection (the default pool is small), they outlive the lease semantics (a hung process that keeps its connection keeps the lock),
and nothing ties them to the queue's fencing.

The old Stage 2 (execution table + subscriber fan-out) is not needed for requirements 1-9: each requester already has its own job row and the Stage 1 cache completion gives each its own signed artifact.
It would only add live progress sharing, which the product does not offer today.

## 5. Recommended design (C)

### 5.1 Schema (migration 006, additive)
```
ALTER TABLE peephole_preview_queue ADD COLUMN IF NOT EXISTS cache_key text;
UPDATE peephole_preview_queue SET cache_key = payload->>'cacheKey' WHERE cache_key IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS peephole_preview_queue_live_lease_per_key
  ON peephole_preview_queue (cache_key) WHERE status = 'leased' AND cache_key IS NOT NULL;
```
`enqueue()` and the inline insert of `createOrGet` set `cache_key`. Rollback: drop the index and the column; old code never reads it.
An expired-but-still-`leased` row keeps the key occupied until it is leased again (recovery picks the oldest row first, and it is the same row) or cancelled: no other job can overtake a crashed leader by accident.

### 5.2 Lease statement
Candidate selection gains one predicate (same clock expression as today):
```
AND NOT EXISTS (
  SELECT 1 FROM peephole_preview_queue sibling
  WHERE sibling.cache_key = queue.cache_key AND sibling.job_id <> queue.job_id
    AND sibling.status = 'leased' AND sibling.lease_expires_at > lease_clock.lease_now)
```
Two workers choosing two same-key rows at the same instant both pass the predicate (neither is committed yet); the **unique index arbitrates**: the loser gets `23505`, which
`lease()` maps to "retry the selection once, then report no lease" (the second look sees the committed sibling). No wait, no lock held across statements.
Different keys never interact; `SKIP LOCKED` still lets other keys proceed past blocked rows (no head-of-line blocking).

### 5.3 Worker side
No change in `PreviewJobWorker` is needed: a follower leased after the leader's acknowledge runs `startWorkerJob` then `completeFromCache` and is `ready` in about a poll; if the cache entry
is missing (leader failed, entry expired, artifact directory gone) it builds normally and becomes the next leader. Queue wait metrics measure it honestly (`queueWaitMs` from the queue row).
Flag: `PEEPHOLE_QUEUE_SINGLEFLIGHT` (default off in the first release): with it off the predicate is not added (the column is still written).

### 5.4 Failure matrix
| Case | Behaviour |
| --- | --- |
| Leader succeeds | cache put at `complete()`, queue row acknowledged (deleted); next follower completes from the cache; a third follower likewise |
| Leader fails deterministically (`BUILD_FAILED`, ...) | its job is `failed`; followers are **not** failed by it (no failure cache): each is leased in turn and rebuilds and fails itself, **serially** (bounded resource use, R-1 extra attempts). Possible later refinement: a short in-database failure hint; not in v1 |
| Leader worker crashes / hangs | renewals stop; after `leaseMs` the row is recovered by any worker (`recovered`, partial job failed `RUNNER_UNAVAILABLE` as today); followers stay blocked until then, then the first follower builds |
| Leader loses its lease (slow renewal) but keeps running | the loop aborts the job (existing); its `complete()` is rejected unless the job is still `publishing`; its cleanup runs as today; the new leader is a different job, so no result of the old leader is applied to it. An old leader's cache put (same key = same inputs) is idempotent and harmless |
| Leader cancelled or expired by its requester | row `cancelled`/job terminal: key freed, next follower leads |
| Follower cancelled / expired | ordinary queued row; never leased |
| Worker slot use by followers | none while blocked |
| Cache entry expires between leader completion and a follower | follower builds (becomes leader), correct |
| Mixed versions (rolling upgrade) | old API rows have no `cache_key`: unconstrained (old behaviour); never less safe |
| Database outage | as today (lease/renew fail -> abort) |

### 5.5 What does not change
Admission, quota, idempotency, ownership (`NOT_FOUND` for others), artifact signing per job id, sandbox/mount/loop/network proofs, retired-bundle procedure, reapers, readiness,
the full-stack and backend queues.

## 6. Metrics
- **Reused unchanged:** `worker_phase_duration_seconds{phase="build"}` count (builds that ended), `worker_sandbox_allocation_seconds` count, `worker_cache_recheck_total{reused}`,
  `worker_queue_wait_seconds`, `preview_end_to_end_seconds`, `shared_queue_*`, `host_sandbox_admission_total`.
- **Meaning change to note:** `shared_inflight_duplicate_jobs/keys` count active jobs that share a key, **including queued followers**, so they stay > 0 by design. Add two gauges
  `shared_executing_duplicate_jobs/keys` (jobs beyond `queued` sharing a key): they must be 0 when the feature works (564 series < 600). Queue depth/age include blocked followers: add one gauge
  `shared_queue_blocked_same_key` (runnable rows blocked by a live sibling), 1 series (565). No other new series. Schema change needed: only the migration above.
- Alternative without new series: derive "duplicate builds" from `build count - distinct keys` in the load generator's own log; weaker (no live signal).

## 7. Implementation stages (each its own PR; Draft; default off)
1. Migration 006 + `enqueue`/`createOrGet` write `cache_key`; no behaviour change. PostgreSQL integration tests for the migration and backfill.
2. Lease predicate + unique index arbitration + flag; `23505` handling; portable SQL-shape tests and PostgreSQL integration tests.
3. Metrics (3 series) + collector query tests.
4. Real-host before/after measurement (same harness, SHA recorded per side), then default on after review.

## 8. Tests
Portable: SQL text contains the predicate only with the flag; `23505` mapped to retry then no lease; flag off = byte-identical statement. PostgreSQL integration: (a) two workers leasing two same-key rows concurrently -> exactly one lease (repeat N times);
(b) different keys both lease; (c) ack frees the key; (d) cancel frees it; (e) expired lease: a sibling cannot lease while the expired leader row still exists, the recovered leader re-leases first; (f) `release()` frees it;
(g) rows without `cache_key` unconstrained; (h) attempts/abandon untouched; (i) many keys x many workers property run; (j) clock skew: worker clock ahead does not free a live sibling.
End-to-end (in-memory and PostgreSQL adapters): R identical requests with W=2/4 -> 1 build, R-1 cache completions, each with its own signed artifact, none readable by other requesters; leader cancelled -> a follower leads; leader failed -> followers each decided independently.
**Failure injection:** kill the leader process mid-build (real-host crash harness, with a shortened lease), stale leader with a paused renewal, database connection drop during lease, cache entry deleted between leader and follower, two API processes enqueuing concurrently.

## 9. Before/after performance plan
Same harness, host, fixture SHA, scenarios A/B/C and 5 independent runs each; product SHA recorded per side; primary metrics **builds and sandbox allocations per scenario** (expected A: 2 -> 1, B: up to 2 -> 1, C unchanged), then
median/range of submit-to-terminal and total scenario time, queue wait, CPU/memory/disk, leases, cleanup and reclamation state; percentiles from histograms are estimates and exact ones come from the load generator.
Acceptance: no duplicate concurrent build, different-key scenarios not slower beyond the measured range, zero unexplained residue. W=4 and R=12 only after this passes and is separately approved.

## 10. Risks and open questions
- Followers wait in `queued`: the user sees "queued" longer (by design); their own deadline still applies (`expiresAt`).
- Deterministic failures repeat serially for each follower (section 5.4); acceptable for v1, measurable by `worker_jobs_total{failed}`.
- The unique index makes a stuck-leased row block its key until recovery: the recovery path is the existing one, and the row is re-leased by the oldest-first rule.
- Not covered: cross-family dedup (full-stack/backend), HTTP admission-time dedup, a cache-miss storm across different plans with the same build output.
