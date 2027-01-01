# Plan: one integrated real-environment verification session for Metrics M5 + M6

Status: plan only, nothing here has been run. Checked against main `8489bba`: S5a #103, S5b #104, allocator fix #106, M5 #105, S6 #108 and M6 #109 are merged. WSL2 Ubuntu-24.04, one suite at a time,
host snapshot before and after, stop on any foreign process or residue, no retry or force deletion after a failure (AGENTS.md). **No step fills the real disk**;
disk-short behaviour is exercised only through the injected `statFilesystem` portable tests and by lowering the configured reserve relative to the real free space.

## Baseline first (before any optimisation, in particular before Singleflight)
Collector cost with metrics off vs on at idle: per-collector duration, scrape latency, process CPU and RSS, lock hold time of the allocation lock and the network lease manager.
Record numbers; they are the pre-Singleflight baseline, together with the M6 series (job duration, recovered leases, end-to-end preview latency by `ready_hit`/`ready_miss`/`failed`, duplicate in-flight) under the load profile of the Singleflight baseline plan (written with the M6 PR). Histogram percentiles are estimates (bucket interpolation), not measured values; report the bucket edges next to every p50/p95.

## Checks
1. Real allocation and reclamation vs metrics: create/mount/destroy N sandboxes; after each phase `peephole_sandbox_*` allocations and reserved bytes equal `findmnt`/`losetup`/bundle listing; zero after reclaim.
2. Network leases: lease/veth/subnet counts equal `ip netns`/`ip link`/nft state during and after jobs; zero after reclaim.
3. Disk reservation and admission refusal (the reserved-bytes gauge equals the sum of the markers on disk, and a job is admitted exactly when the admission rule says so; `refused_disk` is the refusal only and says nothing about cleanup, so cleanup is checked separately in 4): set the reserve so that free space is just short of one more allocation (never fill the disk); a new job is refused, `refused_disk` increments, headroom gauge false, no residue; restoring the reserve admits again.
4. Cleanup after a disk refusal and after other allocation failures (resources reclaimed, judged by gauges and residue, not by the `refused_disk` label): force a failure after publication (e.g. unwritable/failing `fallocate` via a configured tool path); original error returned within well under 10 s, no bundle, retired bundle, temp dir or lock left, gauges back to baseline.
5. Maintenance metrics: tick age and run results over several ticks; removal counters rise when a real orphan is reaped and are lower bounds (a reaper that fails after removing some reports nothing; the network reaper reports no count).
6. Lock contention and collection cost: collectors running while allocations and teardowns run; allocation latency p50/p99 with and without the collectors; network collector lock wait measured (follow-up decision on whether it needs a lock-free read).
7. Existing readiness/DB-outage regression (no real disk filling anywhere in this plan): readiness verdicts unchanged with metrics on; PostgreSQL outage still gives the documented readiness result; the shared_db collector marks stale, never 0; `OUTAGE_COLLECTOR_SESSIONS` stays INCONCLUSIVE until its cause is proven.
8. Metrics cost under real Preview load: concurrent static, backend and fullstack previews; scrape latency, memory growth, dropped/slow collector counts, series count within cap 600.
9. Residue check: end snapshot equals start snapshot (mounts, loops, namespaces, nft, bundle dirs, processes).

10. Real work: real preview jobs of each kind (static, backend, fullstack) from allocation to reclamation, with job duration and recovered-lease counters compared against the job store and worker logs.

## Notes fixed after the M6 merge (main `8489bba`)
- Series: 562 with the cap 600. M6 series to verify against the real run: `worker_job_duration_seconds{outcome}` (a job with an unknown clock is counted in `jobs_total` but not in this histogram), `worker_lease_recovered_total` (needs a real expired-lease takeover; if the harness cannot produce one safely it is NOT_RUN, not PASS), `preview_end_to_end_seconds{result}`.
- `preview_end_to_end_seconds` is not one end-to-end latency: `ready_hit` is the API admission time, `ready_miss`/`failed` run from queue-row creation to the terminal update on the database clock. Check each against its own reference (admission timing in the access log, the queue row's `created_at` and the job's terminal update), and measure the user latency with the external client.
- With metrics off, no observer is attached: confirm the PostgreSQL statement log of a terminal update has no queue read and the process has no `peephole_*` metrics listener.
- Scenarios the existing harness cannot induce safely (an allocation failure after publication, an expired-lease takeover, a database clock skew) are INCONCLUSIVE or NOT_RUN; no test-only switch is added to the product. `OUTAGE_COLLECTOR_SESSIONS` stays INCONCLUSIVE without direct evidence.
