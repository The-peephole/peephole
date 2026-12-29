# P2D — summary: duplicate static builds

Details: `P2D_INFLIGHT_BUILD_DEDUP_DESIGN.md` (investigation, options) and `P2D_WORKER_CACHE_RECHECK.md`
(Stage 1 results). **[measured]** = one local WSL2 host (8 vCPU / 10 GB), ideal scenario; not a production figure.

## Problem
Several requests for the same public repository, commit and static build plan each ran the whole pipeline
(sandbox, rootfs copy, `npm ci`, build, publish). With six identical simultaneous requests at the shipped default
(one worker) the last user waited about 69 s for a 15 s build **[measured]**.

## Cause
Admission looks at the artifact cache once, at request time, and only sees *completed* builds. Every miss gets its
own job and queue row, and the worker never looked at the cache again, so a duplicate that was queued behind an
identical build still rebuilt from scratch. Nothing observes in-flight work. (Paths: `PreviewControlPlane.createInternal`,
`PostgresPreviewJobStore.createOrGet`, `PreviewJobWorker.run`.)

## Design
Stage 1 (implemented, PR #80): after `startWorkerJob` and before `sandbox.allocate` the worker re-checks the cache for
the job's own key and, if valid, finishes **that requester's own job** from it (own id, artifact signed for that
id). It falls back to a real build on any doubt (missing/expired entry, lookup error, unsignable artifact). It does
not write the cache. Cancelled, expired, abandoned or lease-lost jobs never reach it or a sandbox.
Stage 2 (designed, not built): requester jobs subscribe to one shared PostgreSQL-backed execution per cache key.

## Alternatives compared
| Option | Why not (now) |
| --- | --- |
| Return the first requester's job id (active-job dedup) | merges owners, cancellation and idempotency |
| In-process singleflight | API and workers are separate processes; unsafe across processes |
| Requester job + shared execution (Stage 2) | needs schema, queue and fan-out changes; only helps parallel identical builds (W > 1) |
| Reorder `complete()` to cache-then-ready | a cancelled/expired job could register a cache entry to close a millisecond window |

## Quantitative verification [measured; W = 1, R = 6 identical, 3 independent runs per arm, cache emptied per condition]
Sandbox allocations / installs / publishes 6/6/6 → 1/1/1; makespan 69.0 s → 15.2 s; median per-user end-to-end
42.1 s → 15.2 s; device writes 1 615 → 346 MiB; failures 0 of 72 jobs. Control with 6 different cache keys: 6 builds
in both arms, 65.6 s vs 64.8 s (not distinguishable). Deterministic tests: `workerCacheRecheck.test.ts` (20),
`workerCacheRecheckProductionHost.test.ts` (3, real `ProductionArtifactHost`).

## Limits
Parallel identical builds (W > 1, several workers) still run in parallel; single-request latency unchanged; a duplicate
finishes when its turn in the queue comes (about one poll interval), not when the first build ends; `cacheStatus`
stays `miss`; one host, n = 3, ideal overlap; real temporary-database and M11/M12 combined suites not run;
Stage 2 not implemented and not needed for the default configuration.
