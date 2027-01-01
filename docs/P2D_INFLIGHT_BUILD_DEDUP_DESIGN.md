# P2D — in-flight build deduplication: investigation and design

Status: **investigation and design only; no product code changed.** Evidence: the characterization
test `tests/inflightDuplicationCharacterization.test.ts` (8 tests, passing on the current code,
in-memory adapters). Performance numbers below are **projections** unless marked measured.

## 1. How duplicates are handled today (static previews; sources read)

| State | Behaviour today | Where |
| --- | --- | --- |
| 1. Same requester, same idempotency key | one job; replay returns it (`created:false`); different payload → 409 | `controlPlane.ts createInternal`, `jobStore.createOrGet` (`UNIQUE (requester_id, idempotency_key)`, `ON CONFLICT DO NOTHING`) |
| 2. Identical plan **already completed** | admission-time cache hit: job is created directly `ready`, artifact re-signed for the new job id, nothing queued | `createInternal` → `artifactCache.get(cacheKey)`; `peephole_preview_artifacts (cache_key PK)` |
| 3. Identical plan **still queued/running** | **not detected**: a new job and queue row per request | no active-job lookup anywhere; `createOrGet` inserts job + queue row in one transaction |
| 4. Different requesters, same repo/commit/plan | same as 3 (and as 2 once finished); the artifact is already shared across requesters through the cache | cache key has no requester |
| 3b. Queued as a *miss*, an identical build finishes before it starts | **still rebuilt**: the worker never re-reads the cache | `PreviewJobWorker.run` → `startWorkerJob` → `sandbox.allocate` → full pipeline |
| Same requester, different idempotency key | not deduplicated | key scope is `(requester, key)` |

Other facts that shape the design:

* **Cache key** = SHA-256 of `repositoryId, commitSha, contractVersion, runnerVersion, sourceRoot,
  packageManager, installCommand, buildCommand, outputDirectory` (`createBuildCacheKey`). No requester,
  no environment, no user setting. For static plans the only variants are `outputDirectory` and the
  package-free plan; build commands are fixed by the adapters. Another commit/root/output → another key.
* **Limits per requester:** only a per-minute quota (user 10, IP 30, user+repository 5) consumed in
  `create()`; there is **no active-job cap for static previews** (the backend runtime and full-stack
  previews have one: 1 active). The trusted `createForOrchestration` path skips the quota.
* **Completion ordering:** `complete()` marks the job `ready`, *then* `artifactCache.put()`. Between the two
  a new request misses the cache. `put` is last-writer-wins, so duplicate completions leave the cache
  pointing at the last artifact (measured in the characterization test).
* **Lease/retry:** queue row per job (`peephole_preview_queue`, `SKIP LOCKED` lease, renew at ⅓ of the
  lease, `maxAttempts` 3). A recovered partial build is *failed* (`RUNNER_UNAVAILABLE`) and the user
  rebuilds. Active jobs expire after `jobTimeoutMs` (15 min) as `RUNNER_TIMEOUT`.
* **Authorization:** jobs are readable only by `requester_id` (404 otherwise). The artifact URL is
  `https://<artifactId>.<domain>/`; `ProductionArtifactHost.sign()` only extends the artifact's expiry
  (`upsertMaxExpiry`). Sharing one artifact between requesters is therefore **already** the behaviour of
  the cache-hit path.
* **Data boundary:** static plans carry no credentials or user configuration; the GitHub gateway is
  public-only and re-proves public visibility on every resolve (30 s TTL), which `create()` runs for each
  request *before* the cache lookup. M12 user environment, temporary databases, backend runtimes and
  full-stack previews use other tables/queues (`peephole_fullstack_*`, backend store, broker) and are
  **out of scope**. A full-stack preview's frontend build does call the same static control plane via
  `createForOrchestration`, so it would benefit without sharing any backend/M12 data.

## 2. Actual cause of the duplicate work

Admission decides "hit or miss" **once, at request time, from completed builds only**, and every miss gets
its own queue row, sandbox, `npm ci`, build and published artifact. Nothing looks at in-flight work and the
worker does not re-check the cache when it starts. With the shipped default
`PEEPHOLE_WORKER_CONCURRENCY=1` one worker processes the identical jobs **serially** (so simultaneous
identical builds do not run, but each queued duplicate still pays the full build); with W > 1 or several
worker processes identical builds also run in parallel.

Characterization (R = 4 requesters, same plan, before completion): 4 jobs, 4 queue entries, 4 sandboxes,
4 installs, 4 builds, 4 published artifacts; a job leased as a miss rebuilds even after the identical build
finished.

## 3. Options

| Option | Safe across processes | Keeps per-requester ownership/cancel/idempotency | Verdict |
| --- | --- | --- | --- |
| A. Worker-start cache re-check (+ put-before-ready) | yes (PostgreSQL state) | yes (no new sharing) | **Stage 1: adopt** |
| B. PostgreSQL active-job dedup (partial unique index on active `cache_key`; second request gets the first job id) | yes | **no**: one job id, owner and cancel shared; requester B reads A's job; idempotency/quota semantics blurred | reject as such |
| C. In-process singleflight (map `cacheKey → promise`) | **no**: API and workers are separate processes, several workers; lost on restart | n/a | reject; only valid inside one worker process, never claimed for the fleet |
| D. Requester job + shared execution (subscription) | yes (unique active execution per cache key in PostgreSQL) | yes (each requester keeps its own job row) | **Stage 2: design, implement only if Stage 1 is not enough** |

### Stage 1 (small, no schema change)

1. In the worker, **before `sandbox.allocate`**, after `startWorkerJob` succeeds: `artifactCache.get(cacheKey)`;
   on a hit call a new `controlPlane.completeFromCache(jobId, cached)` that, in one `store.update`, moves the
   job `fetching → ready` with the artifact signed for *this* job id and `expiresAt = earlier(cache expiry,
   now + artifactTtl)` (same rule as admission). Signing failure (artifact directory gone) falls through to a
   normal build. No sandbox, no rootfs copy, no install, no build.
2. *(Superseded by the implementation: the order in `complete()` was left unchanged. Registering the cache entry
   before `ready` would let a job cancelled or expired while publishing register an entry, to close a window of a
   few milliseconds that only costs one redundant build.)*
3. Nothing else changes: ownership, quota (still spent at admission), idempotency and cancellation are untouched
   because every requester still has its own job.

Expected effect (**projection**): at W = 1, R identical requests → 1 build and R − 1 cache completions at the
next poll (≈ 1 s each), instead of R builds. For R = 6 the measured P2B makespan 65.5 s would become roughly one
job (measured single job 14.0 s) plus five ≈ 1 s completions, i.e. about 20 s; installs, rootfs copies and
published artifacts drop to 1/R; device writes scale with executions. It does **not** shorten the first job and does
not collapse parallel identical builds at W > 1 (they all start as misses).

### Stage 2 (only if W > 1 / several workers must not run identical builds at once)

* New table `peephole_preview_executions (id, cache_key, status queued|running|succeeded|failed|cancelled,
  artifact_id, error_code, lease…)` with a **partial unique index** `(cache_key) WHERE status IN ('queued','running')`
  and a nullable `execution_id` on `peephole_preview_jobs`. The queue row is keyed by execution, not job.
* Admission (one transaction, after quota and `resolve()`): insert the requester's job as today; `INSERT … ON CONFLICT
  DO NOTHING` the active execution for the cache key; if it already exists, `SELECT … FOR SHARE` it and attach the job
  (no new queue row); if it finished meanwhile the unique index no longer blocks, and the cache lookup (put in the
  completion transaction) answers it. Several API processes serialize on the unique index and the row lock.
* Worker leases executions. Phase changes and completion fan out to **every active subscriber job**; each gets an
  artifact signed for its own job id and its own expiry. Execution completion = one transaction: execution
  `succeeded`, subscribers `ready`, cache put.
* **Cancel** by a requester only cancels *that* job (unsubscribe). The execution is cancelled and its sandbox
  aborted only when no active subscriber remains (`isWorkerJobActive` becomes "has an active subscriber").
* **Failure:** a failed/aborted execution fails nobody silently: infrastructure codes (`RUNNER_UNAVAILABLE`,
  `RUNNER_TIMEOUT`, `RUNNER_DISK_LIMIT`) re-queue the subscribers as a new execution (one new leader by the unique
  index, the others re-attach); deterministic phase failures (`INSTALL_FAILED`, `BUILD_FAILED`, `FETCH_FAILED`,
  `PUBLISH_FAILED`) are reported to the subscribers of that execution, with no automatic retry loop (a user rebuild
  is a new request and consumes quota). Failures are never cached.
* **Lease expiry / worker crash:** same lease/attempt rules as today applied to the execution; a recovered partial
  execution is failed as today and the subscribers are re-queued by the infrastructure rule above, at most once per
  job (bounded by attempts).
* **Job timeout:** each subscriber still expires on its own `expiresAt`; an execution whose subscribers all expired
  is aborted.
* **Rate-limit bypass:** quota is consumed per `create()` before any attach, so subscribing costs the same quota as
  today; a requester cannot obtain more executions than before, and an attached job uses no sandbox.
* **Rollout:** needs migration 006, store/queue/worker changes and PostgreSQL integration tests; it changes the queue
  contract (execution vs job id), so it is a larger, security-reviewed change.

### Data-boundary conditions (both stages)

* Only the static job tables/queue (`static-v1`, `static-v2`); never `peephole_fullstack_*`, backend runtimes,
  temporary databases or M12 user environments.
* Share only on **identical cache key**; assert at attach time that the plan validates through `validateBuildPlan`
  and that `repositoryId/commitSha` equal the requester's resolved plan (the requester's own `resolve()` — public
  visibility proof — always runs first).
* No per-requester field enters the execution (no subject, IP, idempotency key, env, token); the execution
  payload is the existing `QueuedPreviewJob` (repository, plan, cacheKey).
* Artifact access stays capability-by-artifact-id exactly as the cache-hit path already does; job metadata stays
  owner-only (`NOT_FOUND` for other requesters).

## 4. Evaluation plan (not run in this phase)

Metrics for R identical requests (R = 1, 2, 6; W = 1 and 3), before/after Stage 1 under the P1/P2B protocol:
executions actually run (sandbox allocations), npm installs, rootfs copies, makespan and median per-user
end-to-end, CPU (host and node main thread), device writes and dirty pages, failures/residue, cancellation and
failure correctness (cases below). A large performance run is deliberately **not** part of this phase.

## 5. Regression test plan

Stage 1: (a) R queued misses → exactly 1 sandbox/install/build/publish, R − 1 jobs `ready` with distinct signed
artifacts; (b) cache expired/artifact directory missing → falls back to a build; (c) cache put failure does not fail
the job; (d) a job cancelled before start is not completed from the cache; (e) completion → cache visible before
`ready`; (f) cache-completed job has the requester's own id in its artifact reference and cannot be read by others;
(g) different plan/commit/outputDirectory never share; (h) existing worker/quota/idempotency tests unchanged.
Stage 2 adds PostgreSQL integration tests: two API processes admitting concurrently (one execution), join racing
completion, leader cancel with/without other subscribers, leader failure per error class, lease expiry with
subscribers, quota still consumed per request, M12/full-stack paths untouched.

## 6. Recommended scope

Implement **Stage 1** first (worker-start cache re-check + put-before-ready); re-measure; build Stage 2 only if
multi-worker identical builds remain a real cost. Not claimed: any distributed-safety property of option C;
any performance figure above that is marked projection.

## Note (2027-01-01): Stage 2 for the static queue is refined by `docs/SINGLEFLIGHT_DESIGN.md`
Measured duplicate concurrent builds at W=2 (5 of 5 independent runs) make Stage 2 relevant. The refined design keeps this document's Stage 1 and its data-boundary conditions but replaces the execution table and subscriber fan-out by a queue-enforced single live lease per cache key. This section only records the pointer; the text above is unchanged.
