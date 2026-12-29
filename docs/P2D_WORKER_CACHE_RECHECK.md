# P2D Stage 1 — worker-side build-cache recheck

Static (public repository) previews only. No schema change, no shared in-flight execution, no change to
the backend, full-stack, M12 user-environment or temporary-database paths, no concurrency default change.
Design background: `docs/P2D_INFLIGHT_BUILD_DEDUP_DESIGN.md` (PR #79). **[measured]** = this one WSL2 host
(8 vCPU / 10 GB); the scenario is an ideal one (R identical requests arrive together); nothing here is a
production figure.

## 1. Change

* `PreviewControlPlane.completeFromCache(jobId)`: for a job that is `fetching`, look up the cache entry of
  the job's own cache key; if valid, sign the cached artifact **for this job id** (same rule as the admission
  hit: expiry = earlier of cache expiry and now + artifact TTL) and move this job `fetching → ready`.
  Anything uncertain returns `false` and the normal build runs: no entry, expired entry, cache lookup
  error, artifact that cannot be signed (the production host refuses a missing directory), job cancelled or
  expired meanwhile. Persistence errors propagate so the queue retries. It never writes or extends the cache.
* `PreviewJobWorker.run`: after `startWorkerJob` succeeded and before `sandbox.allocate`, call it; on `true`
  return (the existing `finally` still runs the cleanup hook). Abandoned or recovered leases fail in
  `startWorkerJob` first and never reach it.
* **Ordering decision:** `complete()` still marks the job `ready` and *then* registers the cache entry. Putting
  the entry first would let a job that was cancelled or expired while publishing register a cache entry
  (today it cannot), for a window that is a few milliseconds wide and whose only cost is one redundant build.
  So the order is unchanged and no new race is introduced.
* Unchanged: requester-owned job ids and access control (other requesters still get `NOT_FOUND`), quota (spent
  at admission), idempotency (scope `(requester, key)`), cancellation, lease/attempt handling, failure codes.

## 2. Deterministic tests (`tests/workerCacheRecheck.test.ts`, 16; in-memory adapters, gates not timing)

W = 1, R = 6 different requesters: 1 sandbox / install / build / publish, 6 jobs `ready`, 6 distinct signed
references each containing its own job id; other requesters get `NOT_FOUND`; a cancelled duplicate stays
`cancelled` and is not completed; different cache keys never share; an expired entry, an unsignable artifact
and a failing cache lookup all fall back to a real build; a failed or cancelled build registers nothing and
nothing is shared; an abandoned lease never uses the cache; the cache path never rewrites the entry; a reused
artifact never outlives the cache entry; the same idempotency key from two requesters stays two jobs that still
build once; two simultaneous builds leave one valid entry and the next request is a hit.
**W > 1 limitation (asserted):** two workers that start before either finishes both build (2 sandboxes).
The same file run against the unchanged worker fails 6 of 16 (the R-builds behaviour); the characterization
test of PR #79 (8 tests, R builds) fails 3 of 8 on the new code exactly where behaviour changed.

Other checks: format, lint, typecheck; Windows 3 262 passed; Linux 3 334 passed; real gVisor groups
15 + 5 + 4 + 1 + 13 passed with no residue and an unchanged base-image fingerprint (the real suites do not
exercise the cache path; it is covered by the in-memory tests and the PostgreSQL-backed harness below).
**Not run:** real temporary-database suite, M11/M12 combined harness.

## 2.1 Closeout review: expired jobs, lost leases, a missing artifact directory

A second review before merge found three gaps in the first version, each now covered by a test that fails on
the earlier code: (1) `startWorkerJob` does not apply a job's own deadline, so a queued job already past it was
started and, with a valid cache entry, could have been completed `ready`; without one it still allocated a
sandbox until the first cancellation poll (the second part pre-dates Stage 1). `completeFromCache` now applies the
deadline first (the job fails as `RUNNER_TIMEOUT`, never `ready`), and the worker checks `isWorkerJobActive`
(which also applies the deadline) before `sandbox.allocate`, so cancelled or expired jobs cost no sandbox.
(2) A lease already lost (aborted signal) could still complete a job from the cache; the signal is now checked
first. (3) New `tests/workerCacheRecheckProductionHost.test.ts` runs the recheck against the real
`ProductionArtifactHost`: a present artifact is reused and signed; a deleted artifact directory, or one that lost
its `index.html`, is never reused and the job rebuilds (these passed already: the host's `sign()` refuses them).
Cancelled-before-start jobs were already safe (`startWorkerJob` skips non-active jobs).

## 3. Minimal measurement [measured]

Protocol: W = 1, R = 6 requests issued together by 6 requesters, cache table emptied at the start of every
condition, 3 independent invocations per arm (3 min rest, `wsl-pro` stopped during runs, guards unchanged),
same plan order per repetition, alternating before/after. Before = current `main` + the harness change only;
after = Stage 1 + the same harness change. Rootfs fingerprint and hashes identical before and after every run
(11 792 entries; 331.2 MB decimal = 315.9 MiB logical; allocated 345.0 MiB). The earlier P2B figures are not used
as the baseline (different session and ordering); the "before" arm was re-measured here. The control
("distinct") sends the same 6 requests with 6 different cache keys, so nothing can be reused.

| R = 6, W = 1 | Before (main) median [min..max] | After (Stage 1) median [min..max] |
| --- | --- | --- |
| Identical plan: sandbox allocations / installs / publishes | 6 / 6 / 6 (all 3 runs) | **1 / 1 / 1** (all 3 runs); 5 jobs reused the cache |
| Identical plan: makespan | 69.0 s [65.9..70.1] | **15.2 s** [11.0..15.2] |
| Identical plan: per-user end-to-end, median of the 6 | 42.1 s [38.3..42.8] | **15.2 s** [11.0..15.2] |
| Identical plan: slowest user | 69.0 s | 15.2 s |
| Identical plan: device writes (condition + 30 s) | 1 615 MiB [693..1 686] | 346 MiB [112..373] |
| Identical plan: peak dirty pages | 446 MB | 351 MB (444 in the second position) |
| Identical plan: CPU average / peak | 14.8 % / 30.3 % | 12.5 % / 24.5 % |
| Distinct keys (control): allocations | 6 (all runs) | 6 (all runs) |
| Distinct keys: makespan | 65.6 s [63.5..69.6] | 64.8 s [64.5..68.7] (not distinguishable) |
| Distinct keys: per-user end-to-end median | 38.8 s | 37.9 s (not distinguishable) |

Failures 0 of 72 jobs, residue clean after every condition, one artifact digest throughout, MemAvailable ≥ 8.95 GB,
swap 0, no guard tripped. The first position after a rest is slower in both arms (known bias; positions were
balanced across arms). Device writes vary with position; the 4–5x reduction follows the number of builds (6 → 1).

Single-request latency is unchanged (the first build is the same job: about 11–15 s). The 4.5x makespan gain is the
ideal case of six identical simultaneous requests; real benefit depends on how often identical requests overlap.

## 4. What remains / is not verified

* W > 1 or several workers: identical builds that start in parallel still all run (Stage 2 only if that matters).
* A duplicate waits in the queue behind other jobs and is completed when its turn comes (about one poll
  interval of 1 s), not at the moment the first build finishes.
* `cacheStatus` of a recheck-completed job stays `miss` (what admission saw); this PR does not change the API
  contract. Operators can count reuse as jobs that became `ready` without a sandbox allocation (harness `cacheReuse`).
* Cache and artifact expiry only checked with in-memory adapters plus the production signer's contract (missing
  directory ⇒ throws); not exercised against `ProductionArtifactHost` with a deleted directory in an integration test.
* One host, one fixture, n = 3 per arm; no long run; no low-memory run.
