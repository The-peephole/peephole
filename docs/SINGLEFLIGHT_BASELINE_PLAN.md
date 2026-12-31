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

## What is read
| Question | Source |
| --- | --- |
| Builds really executed | `worker_phase_duration_seconds_count{phase="build"}` and `install`/`publish`/`sandbox_allocation_seconds_count`, per ready job |
| Duplicate work in flight | `shared_inflight_duplicate_jobs`, `shared_inflight_duplicate_keys` (sampled gauges: record the maximum seen and the series over time) |
| Reuse | `worker_cache_recheck_total{result}`, `preview_end_to_end_seconds_count{result="ready_hit"}` |
| Queue wait | `worker_queue_wait_seconds` (and `queue_wait_unknown_total`, which must stay 0 here) |
| End-to-end latency | `preview_end_to_end_seconds{result}` and the load generator's own timings |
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
