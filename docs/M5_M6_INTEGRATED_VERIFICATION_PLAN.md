# Plan: one integrated real-environment verification session for Metrics M5 + M6

Status: plan only, nothing here has been run. Checked against main `eba7469` (S5a #103, S5b #104, allocator fix #106 and M5 #105 are merged; S6 and M6 are separate Draft PRs and must be merged before the session). WSL2 Ubuntu-24.04, one suite at a time,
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
