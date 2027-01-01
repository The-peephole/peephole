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

### 5.2 Lease contract (expired leases, recovery, starvation)
A leased row **holds** its key from the moment it is leased until it is acknowledged, released or cancelled, whether or not its lease has expired. The index (claimed leased rows, expired or not) and the lease filter are aligned as follows. A candidate row (the oldest runnable row, `FOR UPDATE SKIP LOCKED`) is skipped when a sibling (same well-formed cache key, other job) is leased and:
1. the sibling's lease is **live**; or
2. the candidate is **queued** (a follower never overtakes an expired leader that has not been recovered yet); or
3. the sibling **holds the claim** (so an expired legacy row cannot be recovered over the claimed expired leader).
Consequences:
- **Recovery first:** the expired leader is itself a candidate (its own siblings are queued rows, which never block it), so it is recovered before any follower is leased; its claim is set again on the same row, so the index does not conflict with itself.
- **Two expired legacy rows** (no claim) do not block each other (rule 3 needs a claim): the first recovered takes the claim and becomes live, the other waits for it; no permanent mutual blocking.
- **Other keys are never blocked:** the filter is per key; `SKIP LOCKED` with the oldest-first order lets other rows pass a blocked one.
- **No starvation:** followers of one key are served oldest-first after each acknowledge; a blocked key costs a poll, not a retry loop.
- **Race arbitration:** two workers that pick two siblings at the same instant both pass the filter (neither is committed); the partial unique index fails the second UPDATE with `23505` on **that index** (`peephole_preview_queue_singleflight_claim`; any other error, including another unique violation, propagates unchanged). The lease is then looked at once more (the winner is committed now, so that key is skipped); a second loss means "nothing to lease now" and the worker polls again.
- **No "never waits" claim:** PostgreSQL's unique-index check **waits** for a concurrent transaction that inserted or updated the same index entry until it commits or aborts. The lease statement is a single autocommit statement, so the wait is bounded by the duration of the competing lease statement (milliseconds) and does not involve any client round trip; the retry happens after it. A stalled **client** cannot hold it (the statement runs on the server). A stalled or very slow **server** is a general failure that already stops leasing. There is no `statement_timeout`/`lock_timeout` on the queue pool today; adding one for the lease statement is a possible hardening (timeouts would be mapped to "no lease now"), not part of the first implementation.
- **Skewed worker clock:** `lease_now` is the later of the worker's time and the database clock (existing behaviour: a clock far ahead makes live leases look expired to that worker). With the filter on, a queued follower is still held back by any leased sibling (rule 2), so a skewed worker cannot free a live leader's key for a follower; it can, as before, re-lease a leader row itself (existing hazard, unchanged, tested).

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
- The table is small (one row per queued or leased job), so the non-concurrent index creation inside the migration transaction is instantaneous.

### 5.4 Fencing: what protects a result after a lease is lost (checked in the code, not assumed)
Queue operations are fenced by attempt and owner: `renew`, `release` and `acknowledge` update or delete only a row with the caller's `lease_owner` **and** `attempts`; after a recovery (attempt 2) the old worker's calls return false ("lost"). The job and cache side is **not** attempt-aware; what protects it is (verified by `tests/staleLeaderFencing.test.ts`):
1. **Recovery fails the partial job.** `startWorkerJob(recovered = true)` moves a job that is not `queued` to `failed` (`RUNNER_UNAVAILABLE`) inside the store's transaction; the recovering worker then stops (no build). Under Singleflight the follower cannot be leased before that recovery and the acknowledge that follows it.
2. **`complete()` is a compare-and-set.** It signs outside the transaction, but the transition to `ready` is `store.update` (`SELECT ... FOR UPDATE` of the job row, status re-checked as `publishing` inside it). A stale leader whose job the recovery failed gets `INVALID_TRANSITION` before anything is published; there is no time-of-check/time-of-use gap between the job-status check and the transition.
3. **The cache mapping** was written after that transition, as an unconditional upsert, so a stale worker that had already committed `ready` but published late could replace a newer mapping. **Fixed in its own PR (#114):** `put` replaces an entry only when the new one expires at the same time or later, in one statement; an older build can never overwrite a newer mapping (tested in memory and on real PostgreSQL, including concurrent publishers).
What is **not** treated as fencing: an `AbortSignal` or the periodic renewal. They shorten the time a stale worker keeps running (renewal every `leaseMs/3`, 70 s by default) but are not a barrier.
A stale leader that finishes **before** any recovery is a normal, valid completion (its job is still its own, its artifact is correct for the key); the later recovery finds the job terminal and does nothing.
Residual risk, accepted and documented: none of the above passes the lease's attempt number into the job/cache write, so the protection is the job state machine, not the queue lease itself. If a future change weakens the recovery rule (1), this fence disappears silently; the tests pin it. Threading the attempt into `complete()` and the cache write in one transaction is possible but larger (it couples the control plane to the queue) and is not needed for the invariants above.

### 5.5 Logical versus physical: cancellation, expiry, lease loss
The design guarantees **one logically valid leader per key** (among ON workers): the row that holds the lease and whose job is still active. It does **not** guarantee that only one sandbox exists physically:
- a leader that lost its lease keeps running until its next renewal fails or the poll sees the job inactive (up to about `leaseMs/3` = 70 s for a hung-but-alive process; about 0.5 s after a cancellation), then tears down; the next leader may start meanwhile;
- a cancelled or expired leader frees the key at once (its row is cancelled/acknowledged), while its sandbox is still being stopped;
- a crashed process leaves its sandbox to the existing reapers (startup reconciliation, maintenance tick, retired-bundle sweep).
The bounds that **do** hold: the number of concurrent sandboxes is limited by the worker slots and by the sandbox/disk/network admission exactly as today; duplicated work caused by these windows is bounded by the window, not by R; no published result of the stale leader can be applied (5.4); reclamation contracts are unchanged. There is no global mutex and no new execution manager.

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
Planned later, **after** the core implementation, as a separate step (562 -> 565, cap 600): `shared_executing_duplicate_jobs` and `shared_executing_duplicate_keys` (jobs beyond `queued` sharing a key; expected 0 with the feature on) and `shared_queue_blocked_same_key` (runnable rows held back by a live sibling). Why: `shared_inflight_duplicate_jobs/keys` count queued followers too and will stay above 0 by design. Alternative without new series: count builds versus distinct keys in the load generator's log (no live signal). No schema change beyond migration 006.

## 8. Implementation stages (each its own Draft PR)
0. **#114** fencing support: `artifactCache.put` never replaces a newer mapping; tests pin the stale-leader fence (independent of the rest).
1. **#115** migration 006 (additive, inert) + helpers + real-PostgreSQL schema tests.
2. **#116** lease arbitration behind `PEEPHOLE_QUEUE_SINGLEFLIGHT` (default off) + real-PostgreSQL arbitration tests; stacked on #115.
3. Metrics (3 series) and their collector tests.
4. Real-host before/after measurement (same harness, product SHA per side), then a decision on the default.

## 9. Tests (implemented in stages 1-2 unless marked)
Portable: the OFF statement equals the pre-feature statement; the ON statement's shape; retry once on a loss of the claim index and only on that index; flag parsing; migration text is additive.
Real PostgreSQL (isolated schema): 12 rounds of concurrent leases across 6 workers (never more than one lease per key, one per key after a sequential look, nothing left to lease); claim recorded and followers' attempts 0; acknowledge frees the next follower; an expired leader is recovered first and not overtaken even by an older-available follower, also with a skewed worker clock; cancel/release free the key and a cancelled follower is never leased; another key is not blocked by an older blocked row; two expired legacy rows recover one after the other; a live legacy leased row blocks ON followers; OFF behaviour (siblings lease together, no claim written); mixed ON/OFF settings and toggling; payloads without a well-formed key; attempts untouched through several leaders; schema: idempotent re-run, existing duplicate leased rows unaffected, expired and live claims conflict, stale claims on non-leased rows constrain nobody, recovery re-lease of the same row, malformed claims rejected. Control plane (stage 0): stale-leader completion rejected after recovery, no cache entry from it, follower's artifact independent; cache put monotonic (memory and PostgreSQL, concurrent). Mutation check: removing the sibling filter made 4 real-PostgreSQL tests and the statement-shape test fail.
Later: end-to-end R identical requests at W=2/4 (1 build, R-1 cache completions, own signed artifacts, none readable by others); failure injection (leader process killed mid-build with a shortened lease, paused renewal, connection drop during lease, cache entry deleted between leader and follower, two API processes enqueuing concurrently).

## 10. Before/after performance plan
Same harness (`baseline-w2`), host, fixture SHA, scenarios A/B/C, 5 independent fresh-server runs each; product SHA recorded per side; primary metrics builds and sandbox allocations per scenario (expected A: 2 -> 1, B: 2 -> 1, C unchanged), then median/range of submit-to-terminal and scenario time, queue wait (followers wait by design: report it), CPU/memory/disk, leases, cleanup and reclamation; percentiles from histograms are estimates and exact ones come from the load generator. Acceptance: no duplicate concurrent build, C not slower beyond its measured range, zero unexplained residue. W=4 and R=12 only after this passes and is separately approved. **Not done in this change.**

## 11. Risks and open questions
- Followers wait in `queued` (longer "queued" for the user); their own deadline still applies.
- Deterministic failures repeat serially for followers (section 6).
- A leased row that is never recovered would hold its key: recovery is the existing path (oldest first), tested.
- Not covered: cross-family dedup, admission-time dedup, a miss storm of different plans with identical output, exporting the flag per process.
- **Open decision (not implemented):** whether to thread the lease attempt into `complete()` and the cache write for a true queue-lease fence (5.4, last paragraph). The current evidence says it is not needed; it is recorded so the decision stays explicit.
