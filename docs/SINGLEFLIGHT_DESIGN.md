# Singleflight for identical static builds: design (no product code in this change)

Status: **design only** (Draft). Supersedes the "Stage 2" sketch of `docs/P2D_INFLIGHT_BUILD_DEDUP_DESIGN.md` for the static job queue; Stage 1
(worker-start cache recheck, `docs/P2D_WORKER_CACHE_RECHECK.md`) is merged and is part of this design. Baseline evidence and its limits:
`docs/SINGLEFLIGHT_BASELINE_PLAN.md`, section 1 below.

## 0. Summary and recommendation

Problem: with two or more static workers, jobs with the **same cache key** that are leased at the same time each build (2 sandboxes, 2 installs, 2 builds,
2 artifacts); measured on the real host (W=2, same key, R=2: 2 builds overlapping for 1.31 s; see section 1).

Recommendation: **enforce "at most one live lease per cache key" inside the existing PostgreSQL queue** (option C below), and let the jobs that were held back
finish through the existing worker cache recheck. Concretely: a nullable **claim** column `singleflight_key` on `peephole_preview_queue` that only a lease taken with the feature on fills, a partial unique index over claimed **leased** rows, and a sibling filter in the lease statement (section 5). Followers simply stay `queued`: they hold **no** worker slot, no sandbox and no lease; when the leader's queue row is acknowledged (or its lease is recovered, or it is cancelled) the next same-key job is leased, finds the artifact in the cache and completes in about one poll. No new table, no claim lifecycle, no new long-lived state; one additive migration and one SQL change, behind a default-off flag (`PEEPHOLE_QUEUE_SINGLEFLIGHT=1`) whose OFF state is the unchanged pre-feature behaviour.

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
| Rolling upgrade | n/a | old workers ignore claims | old workers ignore the column; rows leased by an older or OFF worker carry no claim and are not constrained (no duplicate-prevention guarantee in mixed settings, section 5.1) |

Advisory locks (B without a table) were rejected: they are bound to a held connection (the default pool is small), they outlive the lease semantics (a hung process that keeps its connection keeps the lock),
and nothing ties them to the queue's fencing.

The old Stage 2 (execution table + subscriber fan-out) is not needed for requirements 1-9: each requester already has its own job row and the Stage 1 cache completion gives each its own signed artifact.
It would only add live progress sharing, which the product does not offer today.

## 5. Recommended design (C), as revised after review

### 5.1 Feature flag versus the database constraint (decision)
The first draft put a unique index over **every** leased row, which would also constrain the feature-off path and contradict "off = unchanged". Two alternatives were compared:

| | (1) **claim column**: only a lease taken with the feature ON fills `singleflight_key`; the index covers claimed leased rows only | (2) constraint activation as a separate deployment step (index created by an operator when the flag is switched on) |
| --- | --- | --- |
| OFF behaviour | the index constrains nothing (no row is ever claimed); the lease statement is the old one | the index must be dropped again to get "off"; while it exists, OFF workers are constrained too |
| Rollback | set the flag to 0: claimed rows finish normally, no schema step | drop the index first or OFF workers hit unique violations they do not handle |
| Mixed versions / mixed settings | an older or OFF worker never touches the column and is never refused a lease by the index | an older worker, unaware of the index, gets unexplained `23505` errors |
| Operator error surface | none at the schema level | a forgotten step means the flag is on without the arbiter |
**Decision: (1).** The claim value is the job's cache key taken from the payload at lease time (`payload->>'cacheKey'`, 64 lowercase hex, else no claim); no separate `cache_key` column and no backfill are needed.

What each state means:
- **OFF** (default; `PEEPHOLE_QUEUE_SINGLEFLIGHT` unset, empty or 0): the lease statement is byte-for-byte the pre-feature one (pinned by a test); the claim column is not read or written; behaviour is that of main.
- **ON**: as in 5.2. Every worker process must use the same setting; anything else is a deployment error, not a supported mode.
- **ON -> OFF** (rollback): claimed rows finish normally (ack deletes them); a stale claim on a row that is no longer leased constrains nobody (the index and the filter both require `status = 'leased'`); an OFF worker that recovers an expired claimed row leaves the claim as it is. Schema rollback is not needed (and not done): the column and index are inert.
- **Mixed versions or settings** (an older worker, or a process with the flag off, alongside ON workers): **no duplicate-prevention guarantee**. What still holds: an ON worker never starts a second job for a key while it can see any leased row for that key (claimed or not), so an OFF/legacy lease taken earlier still blocks ON followers; what cannot be prevented: an OFF/legacy worker leasing a sibling at any time. Nothing errors and nothing becomes less safe than before.
- **Several processes with different settings**: the same as mixed settings; the startup line "queue singleflight arbitration is on" is the only per-process signal. A later step may export the setting as a metric label-free gauge (not part of the first implementation).

### 5.1a Claim lifecycle, OFF, rollback, mixed versions (decision after review)
A claim must not outlive its lease, or a released row would carry a stale claim into a later lease by a worker that does not write the claim (feature off, older version) and the index would turn that into a spurious unique violation. A real test showed it: two same-key jobs leased and released with the feature on, then leased together with it off, failed on the second lease. **Fix (in migration 006): a trigger clears the claim whenever a row leaves the leased state** (`BEFORE UPDATE OF status`: release, cancel, any other status change, by any version of the code); a recovery (leased to leased) keeps it; an acknowledge deletes the row. Invariant: a claim exists only on a leased row. The lease filter and the index both look only at leased rows, so an old value on a non-leased row could never constrain anyone anyway.
What each situation guarantees (and what it does not):
| Situation | Behaviour |
| --- | --- |
| OFF from the start | the pre-feature lease statement, no claim ever written; behaviour (not only text) identical to main; pinned by a test and by real-PostgreSQL tests |
| ON -> OFF (switch back) | claimed rows finish normally; released or cancelled rows carry no claim (trigger); an OFF worker that recovers an expired claimed row leaves the claim as it is; nothing errors |
| OFF -> ON | ON workers see leased rows of OFF workers (claimed or not) through the filter; OFF leases taken before the switch are honoured until acknowledged |
| Rollback to an older binary, schema kept | the column, index and trigger stay inert for it: it never writes a claim, its release/cancel clear claims through the trigger, and recovering a claimed row keeps the claim on the same row without conflict |
| ON workers alongside OFF/older workers | **no duplicate-prevention guarantee**: an OFF/older worker can lease a sibling at any time; an ON worker only refrains while it sees a leased sibling |
| Schema rollback (drop trigger, index, column) | optional; safe at any time because no older code reads them |
The OFF contract is behavioural equivalence with main, not a byte-identical statement; the statement is nevertheless kept identical and tested as a cheap proof.

### 5.2 Lease contract (expired leases, recovery, starvation)
A leased row **holds** its key from the moment it is leased until it is acknowledged, released or cancelled, whether or not its lease has expired. The index (claimed leased rows, expired or not) and the lease filter are aligned as follows. A candidate row (the oldest runnable row, `FOR UPDATE SKIP LOCKED`) is skipped when a sibling (same well-formed cache key, other job) is leased and:
1. the sibling's lease is **live**; or
2. the candidate is **queued** (a follower never overtakes an expired leader that has not been recovered yet); or
3. the sibling **holds the claim** (so an expired legacy row cannot be recovered over the claimed expired leader).
Consequences: the expired leader is recovered first (its own siblings are queued rows, which never block it) and keeps its claim on the same row; two expired legacy rows recover one after the other; other keys are never blocked (per-key filter, `SKIP LOCKED`, oldest first); followers of a key are served oldest-first after each acknowledge; a skewed worker clock cannot free a live leader's key for a follower (rule 2).
**Race arbitration and waiting:** two workers that pick two siblings at the same instant both pass the filter; the partial unique index fails the second UPDATE with `23505` on **that index only** (`peephole_preview_queue_singleflight_claim`; any other error, including another unique violation, propagates). The lease is then looked at once more (the winner is committed, so that key is skipped); a second loss means "nothing to lease now" and the worker polls again.
**Termination and timeouts (no speed claim):** PostgreSQL's unique-index check **waits** for a concurrent transaction that inserted or updated the same index entry until it ends. The lease statement is one autocommit statement, so the wait lasts as long as that competing statement runs on the server; no client round trip and no client stall can extend it, and it cannot form a cycle (the statement locks only queue rows, candidates with SKIP LOCKED, and the index entry). It is **not** bounded by a configured timeout: there is no `statement_timeout` or `lock_timeout` on the pool today, so a server-side stall blocks leasing exactly as it already does for every other queue statement. Adding a `lock_timeout` to the lease statement (mapping 55P03/57014 to "no lease now") is a possible hardening, not part of this implementation and not claimed.

### 5.3 Migration safety (migration 006, idempotent, additive)
```
ALTER TABLE peephole_preview_queue ADD COLUMN IF NOT EXISTS singleflight_key text;
CHECK (singleflight_key IS NULL OR singleflight_key ~ '^[0-9a-f]{64}$')          -- added once, guarded
CREATE UNIQUE INDEX IF NOT EXISTS peephole_preview_queue_singleflight_claim
  ON peephole_preview_queue (singleflight_key) WHERE singleflight_key IS NOT NULL AND status = 'leased';
```
- **Existing rows** all have no claim, so the index is empty when created: it **cannot fail** on existing data, including several leased rows for one key (they stay valid and unconstrained), and it never deletes, terminates or changes a running job. There is nothing to pre-validate and no backfill; a read-only operator query (count of leased rows per payload key with more than one row) can be run beforehand for information only.
- **Payload and key consistency:** the claim is derived from the payload at lease time; a payload without a well-formed key (missing, wrong length, upper case, not text) is **never claimed and never held back** (fail open to the old behaviour); the CHECK makes a malformed claim impossible to store.
- **Failure:** the migration runs in one transaction at process start; if it fails, that process does not start (as for every migration) and the running old processes are unaffected; nothing has been switched on by the migration.
- **Activation and rollback:** activation is the flag, not the schema (5.1). Rollback = flag off; schema rollback (drop index, drop column) is optional and safe at any time because no old code reads them.
- The migration also creates the claim-clearing trigger (5.1a) with guarded, concurrency-tolerant `CREATE` blocks, so several processes starting together cannot fail on it; it touches no row.
- The table is small (one row per queued or leased job), so the non-concurrent index creation inside the migration transaction is instantaneous.

### 5.4 Fencing by lease attempt (implemented in its own PR, #118)
**What was wrong (checked and reproduced):** queue operations (`renew`, `release`, `acknowledge`) are fenced by worker and attempt, but the job and cache writes were not: a worker whose lease expired and whose job a new attempt had **leased but not yet recovered** (its `startWorkerJob(recovered)` not yet run) could still `complete()` a job that was `publishing`, because the only protection was the job state. The state-machine protections that remain true (recovery fails the partial job; `complete()` re-checks the status inside `FOR UPDATE`) do not cover that window, and neither an `AbortSignal` nor a periodic renewal does (renewal every `leaseMs/3`).
**Contract:** a worker run carries `{ workerId, attempt }` from the loop into every state change it makes: `startWorkerJob`, `markPhase`, `completeFromCache`, `complete`, `failWorkerJob`. In the same transaction as the change, before the job row is read, the store runs `SELECT 1 FROM peephole_preview_queue WHERE job_id, status = 'leased', lease_owner, attempts = $attempt, lease_expires_at > clock_timestamp() FOR SHARE`. No row: `LeaseLostError`, nothing written. So:
- the **lease is verified against the database row and the database clock** (job id, worker id, attempt, leased status, expiry), never against an expiry stored elsewhere and never against an application clock;
- **no time-of-check/time-of-use gap**: the share lock keeps a recovery (an UPDATE of that queue row) waiting until this transaction ends; either the recovery comes first and the check fails, or the change comes first and the recovery then finds a finished job (both orders are tested with barriers);
- **ready and the cache mapping are one transaction** in the PostgreSQL composition (the artifact is signed before it, nothing slow runs inside); if the mapping cannot be written the job stays `publishing` and nothing is observed; the terminal observation is made only after the commit;
- **lock order** (documented in the store, no other path takes two of these rows): queue row (share), then job row (update), then the artifact mapping row (upsert); admission inserts a job and its own new queue row only; cancellation updates one queue row in a separate statement;
- a worker that loses its lease **stops quietly**: no failure is logged or counted, no failure update is sent (it would be rejected), its workspace is still destroyed in `finally`;
- **not fenced on purpose**: cancellation and expiry (requester or deadline), which are legitimate state changes independent of a lease; the in-memory queue (no leases exist; tests only).
**Roles of the earlier pieces:** the conditional cache upsert of the first version of #114 was **reverted**: an expiry time is not proof of ownership, and with atomic fenced publication a worker that lost its lease can no longer write the mapping at all, so the rule added a weaker second mechanism and a behaviour change for nothing. #114 now holds only characterization tests of the job-state protections. What the fence does **not** add: protection of a worker that still holds a valid, unexpired lease (it is the legitimate leader); that a lease expired only on the database clock but not yet recovered is treated as lost (the job stays `publishing` until the recovery fails it: a result that arrives late is discarded, by design).
Residual risks (stated, not hidden): a healthy worker whose renewals are delayed past the lease (a stalled event loop, a database outage) loses a build that is nearly finished (fail closed); the fence protects state and the mapping, not the physical sandbox (5.5).

### 5.5 Logical versus physical: what is guaranteed and what is not
Guaranteed (among workers running with the feature on, in the tested cases): one **logically valid** leader per key; a worker without a valid lease writes no job state and no cache mapping; followers occupy no slot.
**Not guaranteed:** that only one sandbox exists **physically**. A leader that lost its lease keeps running until its renewal fails or its 0.5 s cancellation poll sees the job inactive, then tears down (for a hung-but-alive process up to about `leaseMs/3` = 70 s plus the abort); a cancelled or expired leader frees the key at once while its sandbox is still being stopped; a crashed process leaves its sandbox to the existing reapers. There is **no proof** that a sandbox is gone within a fixed time after a lease is lost: the bounds that do hold are the worker slots, the sandbox/disk/network admission and the cleanup and reaper contracts, exactly as today; duplicated work in these windows is bounded by the window, not by R. No global mutex and no new execution manager is introduced.

### 5.6 Trust boundary
Equal cache keys mean equal build inputs (repository id, commit, contract, runner version, source root, package manager, commands, output directory): the claim carries **only** the key. It shares no requester field, secret, environment, IP, token or idempotency key; the queue payload is the existing `QueuedPreviewJob`. Each requester still has its own job row, quota charge, ownership (`NOT_FOUND` for others) and its **own signed artifact reference** (the cache completion signs for the follower's job id). The feature touches only the static queue (`peephole_preview_queue`): not the full-stack or backend queues, not temporary databases, not generated secrets, not M12 user environments; full-stack previews only benefit through the frontend child job, which already goes through the static control plane. A cache key never stands for "same user" or "same permission"; it must never be used to share anything but the build output of identical public inputs, as in P2D.

### 5.7 What does not change
Admission, quota, idempotency, artifact signing per job id, sandbox/mount/loop/network proofs, retired-bundle procedure, reapers, readiness, the full-stack and backend queues, the worker and the loop code.

## 6. Failure matrix
| Case | Behaviour |
| --- | --- |
| Leader succeeds | cache put at `complete()`, queue row acknowledged (deleted); the next follower completes from the cache; further followers likewise |
| Leader fails deterministically (`BUILD_FAILED`...) | its job is `failed`; followers are not failed by it (no failure cache): each is leased in turn and decides itself, **serially** (bounded, R-1 extra attempts; a later refinement may add a failure hint) |
| Leader process crashes or hangs | renewals stop; after `leaseMs` any worker recovers the row first (5.2), the partial job is failed `RUNNER_UNAVAILABLE` (5.4), then the first follower builds |
| Leader loses its lease but keeps running | see 5.4 and 5.5: no result applied, physical overlap bounded by the abort window |
| Leader cancelled or expired | key freed at once; next follower leads |
| Follower cancelled or expired | an ordinary queued row; never leased |
| Cache entry expired or artifact directory gone before a follower | the follower builds and becomes the leader |
| Mixed versions or settings | no guarantee, no new failure (5.1) |
| Database outage | as today |

## 7. Metrics
Reused unchanged: `worker_phase_duration_seconds{phase="build"}` count (builds that ended), `worker_sandbox_allocation_seconds` count, `worker_cache_recheck_total{reused}`, `worker_queue_wait_seconds`, `preview_end_to_end_seconds`, `shared_queue_*`, `host_sandbox_admission_total`.
Implemented as a separate step (562 -> 565, cap 600; definitions in `METRICS_DESIGN.md` 6.4): `peephole_shared_executing_duplicate_jobs` / `_keys` (jobs past `queued` sharing a cache key, queued followers not counted; 0 with the feature on except in the bounded overlap of an expired or abandoned leader) and `peephole_shared_queue_blocked_same_key` (runnable queued static rows with a leased sibling of the same valid key, live or expired and not recovered; read only when this process has `PEEPHOLE_QUEUE_SINGLEFLIGHT=1`, otherwise 0 because nothing is held back; a process with another setting is not seen). `shared_inflight_duplicate_jobs/keys` count queued followers too and stay above 0 by design. The 15 s sample can miss a short overlap: a zero between samples is not proof that no overlap happened, so experiments also use direct counts (builds, allocations).

## 8. Implementation stages (all merged to main, in this order)
- **#118** (`814c8b6`) lease-attempt fencing and atomic ready + mapping publication. Its review found a further defect that is fixed in the same PR: a run that ended because its lease was lost returned normally, and the worker loop acknowledged it; an acknowledge by owner and attempt deletes the queue row **even when the lease has expired**, so an unfinished job could never be recovered. Now `worker.run` reports `lease_lost`, the loop leaves the queue row untouched, and `job_failed` is logged only after the fence has accepted the failure update (a rejected one is not a failure of this attempt). Reproduced on real PostgreSQL before the fix (`tests/postgresLeaseLossLoop.test.ts`); the test fails without the loop change.
- **#114** (`aee2857`) characterization tests of the job-state protections (no code change).
- **#115** (`d6c4e0a`) migration 006: claim column, shape CHECK, partial unique index and the claim-clearing trigger, real-PostgreSQL schema tests.
- **#116** (`4bc62db`) lease arbitration behind `PEEPHOLE_QUEUE_SINGLEFLIGHT` (default off).
- **#122** (`9e22402`) end-to-end test with two worker loops (the verification tree #121 was closed).
The PostgreSQL job runs an explicit file list: each PR registers its own test files.
Next: metrics (3 series), real-host before/after measurement, then a decision on the default (it stays off).

## 9. Tests
Portable: OFF statement equals the pre-feature statement; ON statement shape; retry once only on the claim index; flag parsing; migration text additive and the trigger present; fence plumbing (every change carries the lease; a lost lease stops the run quietly, destroys the workspace and sends no failure; atomic vs non-atomic cache path; the loop passes the real attempt).
Real PostgreSQL (each in its own schema; barriers instead of sleeps): **fencing** (new attempt leased but not recovered; expired lease on the database clock while the application clock is two hours ahead; every other state change of a stale attempt; stale and valid publishers of one key racing x8; leader and follower publication with own artifacts and a single observation; cancel; publication rollback; a recovery waiting for an in-flight publication; a publication waiting for a recovery and then rejected); **schema** (13: idempotent and concurrent re-runs, existing duplicate leased rows, expired and live claims, claim cleared by release/cancel/any status change, kept by recovery, stale-claim scenario); **queue** (15: races x12, attempts, recovery, cancel/release, legacy rows, OFF, mixed settings, ON -> OFF, invalid keys, skewed clock); **end to end** with two worker loops (R=4 same key: one build, four ready jobs with their own artifacts, no rows left; OFF builds twice; different keys parallel; cancelled leader). Mutation checks, each killed by real-PostgreSQL tests: sibling filter removed; fence result ignored (6 tests); share lock removed (2 barrier tests); claim-clearing trigger neutralised (5 tests).
Later: W=2/4 runs on the real host; failure injection of a killed leader process with a shortened lease.

## 10. Before/after performance plan
Same harness (`baseline-w2`), host, fixture SHA, scenarios A/B/C, 5 independent fresh-server runs each; product SHA recorded per side; primary metrics builds and sandbox allocations per scenario (expected A: 2 -> 1, B: 2 -> 1, C unchanged), then median/range of submit-to-terminal and scenario time, queue wait (followers wait by design: report it), CPU/memory/disk, leases, cleanup and reclamation; percentiles from histograms are estimates and exact ones come from the load generator. Acceptance: no duplicate concurrent build, C not slower beyond its measured range, zero unexplained residue. W=4 and R=12 only after this passes and is separately approved. **Not done in this change.**

## 11. Risks and open questions
- Followers wait in `queued` (longer "queued" for the user); their own deadline still applies.
- Deterministic failures repeat serially for followers (section 6).
- A leased row that is never recovered would hold its key: recovery is the existing path (oldest first), tested.
- Not covered: cross-family dedup, admission-time dedup, a miss storm of different plans with identical output, exporting the flag per process.
- **Decided:** the lease attempt is threaded into every worker state change and the cache mapping (5.4); the earlier "open decision" is closed. Still open: a `lock_timeout` on the lease statement (5.2), the failure hint for followers of a deterministically failing leader, and exporting the flag per process.

## 12. Result of the official after-Singleflight comparison (2027-01-02)
Main `71107f6` plus the harness-only commit `de95a3e` (#124, Draft); same fixture, W=2, cold, 100 ms polling and fresh server per run as the baseline of section 2. Evidence: `P5-SINGLEFLIGHT-AFTER-W2` (`RESULTS-AFTER.md`, `AGGREGATE.txt`, SHA256SUMS). ON: 15 runs in 5 batches of A, B, C; OFF control: 3 runs on the same main, kept apart from the official baseline.
Measured: A (same key, R=2) builds 2 -> 1, allocations 2 -> 1, peak sandbox and network leases 2 -> 1; B (R=6) builds 2 -> 1, allocations 2 -> 1, cache reuse 5 of 5 followers, leases 2 -> 1; C (different keys) 2 / 2 unchanged and parallel. In every ON run: all jobs ready, 0 cleanup failures, host truth clean, one lease per job with attempt 1. Precisely: while the leader runs, a follower is not leased at all (it holds no worker slot, no sandbox, no attempt: the blocked-same-key gauge counts it); after the leader's acknowledge it takes a normal lease (attempt 1, one slot for the short cache-reuse step) and finishes from the cache, so the lease count equals the job count, `executing_duplicate_jobs` max 0 and `queue_blocked_same_key` max 1 (A) and 5 (B). The OFF control duplicates as the baseline does (gauge executing_duplicate 1, blocked 0).
Latency and CPU as measured: A wall 11.1 s (baseline 10.8), B 10.7 s (12.9), C 10.1 s (10.8); server CPU A 2.58 s (3.03), B 2.78 s (4.78), C 3.29 s (3.24); system CPU busy A 13.8 (22.1), B 14.0 (25.1), C 22.1 (22.2). The max queue wait of A rises to 11 s by design (the follower waits for the leader). Differences are not attributed to Singleflight alone: the baseline ran on `a2d091e`; the control on the new main (n=1) matches the baseline, which separates the switch for builds, allocations and wall time. The 15 s collector can miss short overlaps: gauges are lower bounds, direct build and allocation counts decide. Not measured: W=4, R=12, HTTP admission path.
The 20 INCONCLUSIVE evidence lines of the ON batches (4 per batch: build overlap and duplicate-build checks of A and B, where only one build exists) and the 0 of the OFF control match the raw logs. Evidence integrity: the original manifest `SHA256SUMS.txt` of the evidence folder no longer verifies for 3 files of the first, aborted attempt (`logs/snap-overall/...`), because a second preflight wrote its snapshot there; this is recorded in `EVIDENCE-NOTES.md`, the manifest was not regenerated and `SHA256SUMS-after.txt` covers the final state. The preserved directories, database and role of the aborted attempt were not deleted. Accepted results: build and sandbox allocation -50 % for same-key R=2 and R=6, different keys unchanged and parallel, 15 ON and 3 OFF runs finished normally. Remaining limits stay open as follow-ups: `lock_timeout` on the lease statement, failure sharing for deterministic failures, physical sandbox singleness. The default stays OFF until the final integrated verification.
