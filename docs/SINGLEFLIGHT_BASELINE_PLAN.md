# Plan: baseline measurements before Singleflight

Status: **plan only**. Singleflight is not implemented and no load test has been run. The measurements run inside the integrated real-environment session of
`docs/M5_M6_INTEGRATED_VERIFICATION_PLAN.md` (WSL2, one suite at a time, host snapshot before and after, no real disk filling), after S6 and M6 are merged.
Everything is measured with the series in `docs/METRICS_DESIGN.md` (section 6.6 for M6) plus the load generator's own log of request times.

## What is compared
The same scenarios run **before** and **after** an optimisation under identical conditions (same commit, same host, same bases, same worker count, cold or warm cache as stated).
This plan fixes the "before" side; it is the pre-Singleflight baseline.

## Scenarios (each repeated at least 5 times; keep every raw run)
1. **Same cache key, concurrent**: R identical requests (R = 1, 2, 6, 12) arriving together, one worker. P2D measured 6/6/6 (jobs, sandbox allocations, builds) for R = 6; this is the number to reproduce, not assume.
2. **Different cache keys, concurrent**: R requests, all different keys (different commits of fixture repositories). Singleflight must not add work or wait here; the baseline is the queue wait and throughput of plain parallel jobs.
3. **Cold cache / warm cache**: the artifact cache empty vs. filled with the same key (admission `ready_hit`), and the effect of a cache entry that appears while jobs wait (worker `reused`).
4. **One worker / several workers** (1, 2, 4 loops): same scenarios 1 and 2; shows how duplicate work grows with parallelism.
5. **Mixed**: a realistic mix (for example 70 % repeated keys, 30 % distinct) at a fixed arrival rate for a fixed time.

## Rules that keep the numbers honest (checked against the code at main `8489bba`)
1. **Identical work, separate jobs.** Every request of a same-key scenario carries its **own** `Idempotency-Key`. The same key is a replay (`peephole_admission_total{result="replay"}`, no job created, `created=false`) and would make the duplicate count look better than it is. Proof per run: requests sent = `created_miss` + `created_hit` + `replay` + errors in `peephole_admission_total`, **replay must be 0**, and the number of distinct job ids returned equals the number of `created_*`. Admission quota (per user, per user and repository, default 5) can answer `RATE_LIMITED`: use distinct requester subjects or a quota large enough for R, and count `RATE_LIMITED` as not sent.
2. **Three kinds of "finished without a build", told apart:** admission hit (`created_hit`, `preview_end_to_end_seconds{result="ready_hit"}`, no queue row), worker reuse (`cache_recheck_total{result="reused"}`, a job that was a miss at admission), real build (`phase_duration_seconds{phase="build"}` and a sandbox allocation). Jobs ready = hit + reuse + built.
3. **Builds really executed: logs and metrics, both.** Metrics: `phase_duration_seconds_count{phase="build"}` and `worker_sandbox_allocation_seconds_count`. Logs: the structured worker log, one `phase_finished` with `phase=build` per finished build phase (outcome ok or failed) and one `sandbox_allocated` per allocation. The two must agree; a disagreement is itself a finding.
4. **The build histogram count is not "builds started".** It counts build phases that *finished* (ok or failed); a worker killed mid-build, a lost process or a lost lease before the event emits nothing, and a plan without a build command (static content) has no build phase at all. It has no outcome label either. Use it as "builds that ended" and reconcile with the log. Completed and failed builds are separated by `worker_jobs_total{outcome}` and `worker_job_errors_total{code="BUILD_FAILED"}` (and the job's terminal status), not by the histogram.
5. **`shared_inflight_duplicate_jobs`/`_keys` are sampled.** The collector reads them every interval (default 15 s, stale values are omitted): a short burst between two reads is never seen, so the maximum observed is a **lower bound** of the real maximum, and the integral over time is not available. Report it as "observed max (lower bound)", together with the sampling interval; the exact duplicate work is the difference between builds ended and distinct cache keys.
6. **Product and fixture identity.** Before and after runs each record the product commit SHA (the full 40 hex), the fixture repository commit SHAs and the fixture contents hash, the base rootfs identity, the worker count, host and WSL kernel, the configuration values that matter (lease, timeouts, quota, collector interval). Only the product SHA may differ between the two sides; fixtures, environment and load profile are kept identical (the harness refuses to run otherwise).
7. **User-perceived latency comes from the load generator only:** from the instant the request is sent until the terminal state (`ready`/`failed`) is first observed by that client. The generator polls the job; record the polling interval and note that every latency has an error of up to one interval (use a short fixed interval, e.g. 100 ms, record it, and never compare runs with different intervals). The server-side metrics are different quantities on different clocks: `ready_hit` is the API's admission time; `ready_miss` and `failed` start at queue-row creation (database clock) and end at the terminal update. They are never added to, or compared with, the client latency or with each other as one "end-to-end".

## What is read
| Question | Source |
| --- | --- |
| Builds that ended | `worker_phase_duration_seconds_count{phase="build"}` (rule 4), `install`/`publish` and `sandbox_allocation_seconds_count`, per ready job, reconciled with the log |
| Duplicate work in flight | `shared_inflight_duplicate_jobs`, `shared_inflight_duplicate_keys` (sampled gauges, rule 5: observed maximum is a lower bound) |
| Reuse | `worker_cache_recheck_total{result}`, `preview_end_to_end_seconds_count{result="ready_hit"}` |
| Queue wait | `worker_queue_wait_seconds` (and `queue_wait_unknown_total`, which must stay 0 here) |
| Latency | the load generator's own timings (the user latency); `preview_end_to_end_seconds{result}` only as the server-side parts described in rule 7 |
| Job time on the worker | `worker_job_duration_seconds{outcome}` |
| Failures and recovery | `worker_jobs_total{outcome="failed"}`, `worker_job_errors_total`, `worker_lease_recovered_total`, `worker_lease_total{outcome}` |
| CPU, memory | process gauges and host `ps`/cgroup readings during the run |
| Disk and network | `host_sandbox_*`, `host_bundles_free_bytes`, `host_network_leases`, sandbox admission counters; no step may fill the disk |
| Resource reclamation | after every run: allocations, reserved bytes and leases back to the starting values, no retired bundle, mount, loop device, namespace or container left |

## Reading percentiles correctly
p50 and p95 from these histograms are **estimates**: `histogram_quantile` interpolates linearly inside a bucket and the buckets are 5 ms ... 300 s with edges 2 to 2.5 times apart,
so a reported p95 can be off by up to the width of its bucket. Report the bucket edges next to every percentile, compare before/after only when the difference is larger than a bucket,
and take exact p50/p95 from the load generator's own per-request times (an independent measurement). Cumulative counters are differenced between the start and the end of a run;
gauges (duplicates in flight) are sampled and reported as observed minimum/maximum, never as a total.

## Success criteria for the baseline (not for the optimisation)
- every run's counters reconcile: jobs started = ready + failed + still active; builds executed + reused = ready; queue wait unknown = 0;
- no residue after any run; no failed job without a recorded error code;
- the measurement cost of metrics itself (collector duration, scrape latency, memory growth) is recorded with metrics on and off for the same scenario.

## Not part of this plan
Implementing Singleflight, changing the queue, the cache or the admission path, any AWS or paid resource, and any load test run before the integrated session is approved.

## What the pilot established, and what blocks the real experiment (2027-01-01)
Evidence: `C:\dev\evidence\peephole\P5-METRICS-M5M6-REAL` (pilot R6, hash-listed) and `...-DIAG` (diagnosis D1, D2).

**Measurement scope of the pilot (what the numbers mean):** jobs were inserted with the product's own `PostgresPreviewJobStore.createOrGet`, not through the HTTP API. Therefore: HTTP idempotent replay and API cache hits (`ready_hit`) were **not applicable**, not zero; "store created N distinct jobs" is a separate fact; the client latency is **database submit until the polled job row is terminal** (poll 100 ms), not a user request; a "warm" run is a **worker reuse** (`cache_recheck reused`), not an API hit. The real API path (GitHub plan resolution, admission, `ready_hit`) is a separate scope that needs credentials.
**Measured with W=1 (one run each, not performance results):** one cold build ~10-11 s end to end, a worker reuse ~0.9 s, six identical requests cost one build because the worker serialises them and the cache is filled by the first; nothing in W=1 can show duplicate builds. A W=2 run with load never executed.
**Blockers before the real experiment:**
1. The first pilot left one allocation bundle after three W=1 scenarios and the following W=2 server did not start. A diagnosis run of the single same-R2 scenario on a fresh server did **not** reproduce it, and W=2 starts cleanly on a clean environment. Cause: unexplained (INCONCLUSIVE). The sequence that produced it (R1-cold, R1-warm, then R2-cold on one server) must be examined once, with the diagnostic harness, before a long run can be trusted. Cleanup runs after the job is `ready` and a failed cleanup never changes the job status: only `cleanup_finished{failed}`, `peephole_worker_cleanup_total{outcome="failed"}` and stderr show it, so every run must record those and stop at the first unexplained residue.
2. The collector interval (15 s) is longer than a pilot job (~10 s): allocation/lease gauges can miss a whole job. Use logs and counters, or lengthen the work.
3. Unknown is not 0: a failed scrape, an absent series, a stale collector or an unreadable marker must be reported as unknown (the harness now does).

## D3 and D4 results (2027-01-01, each run once; evidence `P5-METRICS-M5M6-D3D4`, hash-listed)
- **D3** (W=1, one server, R1 cold -> R1 warm (same key) -> R2 cold (new key), pilot timings): the earlier leftover bundle was **not reproduced**: every scenario ended with 0 bundles, 0 retired, 0 allocating, 0 leases, 0 reserved bytes, one own `cleanup_finished` (ok) per allocation, metrics agreeing. This does **not** show the earlier problem is fixed; it stays an unresolved intermittent item and the harness still stops at the first unexplained residue.
- **D4** (W=2, same key R=2, separate job ids and idempotency keys, jobs submitted 5 ms apart): 2 allocations, 2 builds, 0 reuse, the two builds **overlapped 1.31 s** (each build ~1.4 s; the installs before it overlapped longer), both jobs `ready`, cleanup ok twice, everything reclaimed. First direct evidence of a duplicate concurrent build; W=1 gave 1 build + 1 reuse for the same request.
- **Limits that remain:** jobs are inserted through the product's store, not the HTTP API (no GitHub plan resolution, no API admission or `ready_hit`); latency is DB submit -> terminal observed by polling (100 ms); one run per condition is not a distribution; the 15 s collector can miss a ~10 s job, so allocation and lease evidence comes from the directories and the worker log, not the gauges.

## Official W=2 baseline (2027-01-01)
Executed once as 3 scenarios x 5 independent fresh-server repetitions (A same key R=2, B same key R=6, C different keys R=2, all cold); results, median/range and limits are in `docs/SINGLEFLIGHT_DESIGN.md` section 2 (evidence `P5-METRICS-BASELINE-W2`). Finding: the same key built twice concurrently in 10 of 10 runs of A and B.
