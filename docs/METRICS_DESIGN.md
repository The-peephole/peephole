# Metrics endpoint design (proposal; nothing is implemented)

Status: design only, written at `main` `48319a3`. No product code, configuration, dependency or deployment changes with this document.
It builds on `docs/P3_OBSERVABILITY_INVENTORY.md`, `docs/READINESS_DESIGN.md` and the P2D documents. Every statement about the current code was read
from the source at that commit; figures marked **estimate** are not measured.

## 0. Summary of the proposal

- Add a **pull-based, in-process metrics registry** with a **fixed series set**, rendered as Prometheus text exposition by a small in-house formatter.
  No new runtime dependency.
- Serve it from a **separate listener bound to loopback only, off by default**. It is not a route on the API port, and `/healthz` and `/readyz` are
  untouched.
- Reuse what exists: the worker log events and the aggregator in `services/preview-worker/workerMetrics.ts`, the worker-loop activity trackers, the
  readiness probe, and the allocator and lease accessors. Add instrumentation only where a question cannot be answered today (end-to-end latency,
  admissions, queue depth and age, duplicates in flight, sandbox admission refusals, lease recovery).
- Database-derived gauges are refreshed by a **collector on a timer** (bounded query, timeout, one outstanding run), never inside a scrape or a
  request. A scrape only reads values already in memory.
- Everything that records is wrapped so that it cannot throw into, delay, or change the outcome of a request, a job, a lease or a cleanup.

## 1. What can be observed today (verified in the source)

| Area | Fact | Where |
| --- | --- | --- |
| Worker events | Ten fixed log events (`job_started`, `cache_recheck`, `sandbox_allocated`, `phase_finished`, `job_completed`, `job_failed`, `cleanup_finished`, `lease_acquired`, `lease_renewed`, `lease_finished`) built from enumerations; the job id appears only as a validated `correlationId` in log lines | `services/preview-worker/workerLog.ts` |
| Worker aggregator | Fixed series set made at construction; counters `jobs_started_total`, `queue_wait_unknown_total`, `jobs_total{ok,failed}`, `job_errors_total{8 codes + UNKNOWN}`, `cleanup_total{ok,failed}`, `lease_total{5 outcomes}`, `lease_renew_total{ok,lost,error}`, `cache_recheck_total{reused,miss}`; histograms `phase_duration_ms{fetch,install,build,publish}`, `sandbox_allocation_ms`, `queue_wait_ms`, `lease_duration_ms`; 15 fixed bounds from 5 ms to 300 s; `record`/`sink` never throw; `snapshot()` returns fresh plain data | `services/preview-worker/workerMetrics.ts` |
| Production wiring | The same sink writes each allowlisted event as one JSON line (drop-on-back-pressure writer with an `'error'` listener) and feeds the aggregator; the snapshot is written **only once, at shutdown** | `services/production/workerObservability.ts` |
| Gaps in the aggregator | `job_completed` carries `durationMs` but no histogram observes it; `lease_acquired.recovered` and `.abandon` are not counted; nothing records the admission side | same |
| Process model | `services/production/server.ts` runs the API, all worker loops (static, backend, full-stack), maintenance, the artifact host and the TLS-ask server **in one Node process**. The P2D documents describe API and workers as separate processes (the intended scale-out shape), so the design must be correct in both | `server.ts`, `docs/P2D_*` |
| HTTP | One `handle()` in `nodeHttpServer.ts` for all API routes; routes: `/healthz`, `/readyz`, `/v1/auth/github/start`, `/v1/auth/github/callback`, `/v1/auth/session`, `/v1/preview-jobs[/:id]`, `/v1/fullstack-previews[/:id]`, `/v1/backend-runtimes[/:id]` and the GitHub gateway routes | `services/preview-api/*` |
| Admission | `PreviewControlPlane` decides: idempotent replay, quota (`RATE_LIMITED` 429), plan resolution (`UPSTREAM_UNAVAILABLE`, `UNSUPPORTED_REPOSITORY`), cache lookup → `cacheStatus` `hit`/`miss` | `controlPlane.ts` |
| Durable state | `peephole_preview_jobs` (status, `cache_status`, timestamps, `cache_key`), `peephole_preview_queue` (status `queued`/`leased`, `available_at`, `lease_expires_at`, `attempts`; **the row is deleted on acknowledge**), `peephole_preview_artifacts` (cache, with an `expires_at` index), `peephole_preview_quota`; analogous full-stack tables | `postgres/migrations` |
| Queue clock | queue wait is computed from the database clock (lease query) | `postgres/queue.ts` |
| Readiness | `ReadinessProbe` logs only on a change of the failing set; results are not exposed | `services/production/readiness.ts` |
| Worker liveness | `WorkerLoopActivityTracker` per loop with state `starting`/`idle`/`busy`/`draining`/`stopped`; `MaintenanceHeartbeat` | `services/shared/workerActivity.ts`, `readiness.ts` |
| Sandbox disk | `listOwnedAllocations()`, `hasAdmissionHeadroom(expectedOutsideBytes)`, `reapRetiredAllocations()` (returns a count), statfs of the bundles filesystem | `sandboxDisk.ts` |
| Network | `NetworkLeaseManager.listOwnedLeases()`; pool size `NETWORK_POOL_SIZE = 16384` | `subnetAllocator.ts` |
| Reapers | `reap()` of the container, secret, credential, user-environment and artifact-host reapers returns the list of what was reaped; the network reaper returns nothing; the cache purge returns a row count | `*OrphanReaper.ts`, `artifactCache.ts` |
| GitHub gateway | in-process request cache and quota state (`remaining`, `resetAt`) | `githubGateway.ts` |
| Existing loopback listeners | the API host and the TLS-ask server are loopback listeners (precedent for a separate port) | `server.ts`, `artifactTlsAskServer.ts` |

## 2. Constraints this design must satisfy

1. No user id, requester subject, job id, correlation id, repository owner/name/URL, commit, cache key, path, host, token or any exception or process text
   in a metric name, label or value. Labels come only from closed enumerations in the code.
2. `/healthz` and `/readyz` contracts and behaviour do not change; readiness never depends on metrics, metrics never depend on readiness.
3. Metrics are never a condition of a request, a job, a lease, a cleanup or a shutdown succeeding. Losing a metric is acceptable; stalling or crashing is not.
4. Not public by default. Off by default.
5. Bounded memory and CPU independent of traffic and of the number of jobs, repositories or users.
6. Use the existing structure first; a new dependency or an external service only with a reason and an alternative (section 3).
7. Lessons already in `AGENTS.md`: a stream written directly needs an `'error'` listener and must drop, never wait, under back-pressure; a sink writes a projection
   of allowlisted fields; time across machines is measured on the database's clock; a claim such as "cannot delay/throw/leak" needs a test that tries to break it.

## 3. Format, transport and dependency options

| Option | For | Against | Verdict |
| --- | --- | --- | --- |
| A. Keep the JSON snapshot, log it periodically | zero new surface | live gauges (queue depth) impossible, no standard consumer, snapshot only at shutdown today | rejected as the end state |
| B. **Prometheus text exposition, pull, in-house formatter over the existing aggregator** | widely consumed by self-hosted scrapers and agents; maps directly to fixed-bucket histograms; pure and testable; no dependency; no outbound traffic | we maintain a ~150-line formatter and must test format conformance | **proposed** |
| C. `prom-client` | ready-made | new dependency and supply-chain surface; a global default registry and runtime metrics we did not review; label values are created dynamically (the cardinality risk this design forbids); histogram buckets are re-implemented | rejected for v1; can be revisited if the formatter grows |
| D. OpenTelemetry SDK/exporter | standard tracing + metrics | large dependency tree, usually pushes to a collector, tracing is out of scope here | rejected for v1 |
| E. Push to a hosted monitoring service | no scraper to run | external service, cost, data leaves the host, credentials | out of scope (owner decision; not assumed) |

Consumer: nothing is required to exist. A self-hosted Prometheus-compatible scraper or agent on the same host is the natural consumer; choosing and running one is a
separate owner decision. The formatter output is also readable with `curl` for the verification runs.

Units: Prometheus base units. The aggregator keeps milliseconds internally; the formatter converts to seconds (`_seconds`) and bytes. Histogram buckets are exposed
cumulatively with `le`, `_sum`, `_count`, using the existing 15 bounds (0.005 s ... 300 s), reused for end-to-end latency.

## 4. Endpoint placement, access control, exposure

- **Separate listener**, not a route on the API port: a slow scraper cannot occupy API sockets, and a reverse proxy that forwards the API port forwards nothing
  extra. (The proxy configuration is not tracked in this repository, so "the proxy does not expose it" cannot be asserted; a port nobody routes to is the safer default.)
- **Off by default** (`PEEPHOLE_METRICS` unset or not exactly `1`). When on: host fixed to `127.0.0.1` (a non-loopback value is a configuration error and the
  listener is not started), port from `PEEPHOLE_METRICS_PORT` (validated, must differ from the other listeners).
- `GET /metrics` only; other methods 405, other paths 404; no body is read; no query parsing; `Host` header must be the loopback name and port (guards against DNS
  rebinding from a browser on the same machine), otherwise 421; no CORS headers; `Cache-Control: no-store`; `X-Content-Type-Options: nosniff`;
  `Content-Type: text/plain; version=0.0.4; charset=utf-8`.
- **Hardening of the listener**: at most 1 scrape being served (others get 503 at once), `maxConnections` small, header and request timeouts of a few seconds,
  keep-alive off, response size cap enforced by the renderer (section 8), `'error'` and `'clientError'` listeners so a bad client cannot raise an uncaught exception.
- **Remote scraping** is not part of v1. If ever needed: a private-interface bind plus a bearer token read from a root-0600 file (never an env value, never logged),
  a separate review, and a real-host check that the port is not reachable from outside.
- **What the output still reveals**: load, queue pressure, failure mix and disk headroom are operationally sensitive even without identifiers, which is why
  loopback-only is the default. Aggregate numbers about requesters (for example "most active jobs of one requester") are single integers without identity.
- `peephole_build_info{version}` carries the package version only (one series); no commit, path or host name.

## 5. Ownership and the process model

The same code must be right when API and workers share a process (today) and when they do not. Three kinds of series, distinguished by **name**:

| Kind | Name prefix | Meaning when several processes exist | Examples |
| --- | --- | --- | --- |
| Process-local counters/histograms/gauges | `peephole_` | a scraper sums them across processes | HTTP requests, worker events, in-flight jobs, event-loop delay, memory |
| Shared state read from PostgreSQL | `peephole_shared_` | every process reports the same value; **do not sum**; take any one | queue depth, oldest queued age, cache entries, duplicates in flight |
| Host-local resources | `peephole_host_` | one value per host; the process that owns the resource reports it | sandbox disk, network leases, free bytes on the bundles filesystem |

Owners: the API composition owns HTTP and admission series; each worker loop family owns its event series (already true: the aggregator is fed by the worker sink);
the maintenance task owns reaper/purge series; the collector (section 8) owns the shared and host series. A shared series is exported only by a process that has the
database pool; with several processes the operator may disable the shared collector on all but one (`PEEPHOLE_METRICS_SHARED=0`), documented, default on.
Per-process identity is **not** a label (it would be a free-form value); the scraper's own target label identifies the source.

## 6. Metric catalogue (v1)

Types: **C** counter (monotonic), **G** gauge, **H** histogram. "Exists" = already produced by the aggregator today; "event" = new instrumentation at a place
that already exists; "collector" = new timed read. Label sets are closed enumerations.

### 6.1 Jobs and workers (process-local)

| Metric | Type | Labels | Source | Status |
| --- | --- | --- | --- | --- |
| `peephole_worker_jobs_started_total` | C | - | `job_started` | exists |
| `peephole_worker_jobs_total` | C | `outcome` ok/failed | `job_completed`/`job_failed` | exists |
| `peephole_worker_job_errors_total` | C | `code` (8 job codes + `UNKNOWN`) | `job_failed` | exists |
| `peephole_worker_phase_duration_seconds` | H | `phase` fetch/install/build/publish | `phase_finished` | exists |
| `peephole_worker_sandbox_allocation_seconds` | H | - | `sandbox_allocated` | exists |
| `peephole_worker_queue_wait_seconds` | H | - | `job_started.queueWaitMs` (database clock) | exists |
| `peephole_worker_queue_wait_unknown_total` | C | - | `job_started` | exists |
| `peephole_worker_cleanup_total` | C | `outcome` | `cleanup_finished` | exists |
| `peephole_worker_lease_total` | C | `outcome` (5) | `lease_finished` | exists |
| `peephole_worker_lease_duration_seconds` | H | - | `lease_finished` | exists |
| `peephole_worker_lease_renew_total` | C | `outcome` ok/lost/error | `lease_renewed` | exists |
| `peephole_worker_cache_recheck_total` | C | `result` reused/miss | `cache_recheck` | exists |
| `peephole_worker_job_duration_seconds` | H | `outcome` | `job_completed`/`job_failed` `durationMs` (already in the event) | event: observe a field that is ignored today |
| `peephole_worker_lease_recovered_total` | C | - | `lease_acquired.recovered` | event: count a field that is ignored today |
| `peephole_worker_loops` | G | `family` static/backend/fullstack, `state` (5) | `WorkerLoopActivityTracker.state` | collector (reads the trackers) |
| `peephole_worker_busy_ratio` | G | `family` | busy loops / loops | derived at scrape from the line above |

The worker families other than `static` have no event stream today (only the loop activity). v1 covers `static` jobs fully and the other two families by loop state
and by the shared queue gauges; their event series are a later milestone, not a promise.

### 6.2 End-to-end latency (the user-visible number)

| Metric | Type | Labels | Source | Status |
| --- | --- | --- | --- | --- |
| `peephole_preview_end_to_end_seconds` | H | `outcome` ready/failed, `cache` hit/miss | elapsed from job creation to the terminal state | **new, needs a database-clock elapsed value** |

Computing it with the worker's clock would break the cross-machine rule. The terminal-state update (`complete`/`fail` in the job store) can return
`now() - created_at` from the database in the statement it already runs; a cache hit at admission is observed there with `cache="hit"` and the elapsed time of the
admission itself. This needs a small, separate code change (milestone M6) and is called out in section 11.

### 6.3 API and admission (process-local; the API composition owns them)

| Metric | Type | Labels | Source | Status |
| --- | --- | --- | --- | --- |
| `peephole_http_requests_total` | C | `route`, `status_class` 2xx/3xx/4xx/5xx | `NodePreviewApiServer.handle` | event |
| `peephole_http_request_duration_seconds` | H | `route` | same | event |
| `peephole_http_requests_in_flight` | G | - | same | event |
| `peephole_admission_total` | C | `family`, `result` (see below) | control planes | event |

`route` is a **closed set** chosen by matching the method and path shape, never the raw path: `healthz`, `readyz`, `auth_github_start`, `auth_github_callback`,
`auth_session`, `preview_jobs_create`, `preview_jobs_item`, `fullstack_previews_create`, `fullstack_previews_item`, `backend_runtimes_create`,
`backend_runtimes_item`, `github_gateway`, `other`. A path that matches nothing is `other`, so a scanner cannot create series. (The exact gateway paths are
confirmed in milestone M3.) `/healthz` and `/readyz` are counted like any route; their responses are not changed.

`result` for admission: `created_miss`, `created_hit`, `replay` (idempotent repeat), and one value per `PreviewApiErrorCode` that admission can raise
(`RATE_LIMITED`, `UNSUPPORTED_REPOSITORY`, `UPSTREAM_UNAVAILABLE`, `INVALID_REQUEST`, `UNAUTHORIZED`, `FORBIDDEN`, `NOT_FOUND`, `CONFLICT`, `INTERNAL_ERROR`,
`INVALID_TRANSITION`). The count of requests turned away by quota is therefore `result="RATE_LIMITED"`; no requester is named.

### 6.4 Shared state from PostgreSQL (`peephole_shared_`, read by the collector)

| Metric | Type | Labels | Query shape (bounded, indexed) | Cost note |
| --- | --- | --- | --- | --- |
| `peephole_shared_queue_depth` | G | `family`, `state` queued/leased | `SELECT status, count(*) FROM <queue> GROUP BY status` (rows disappear on acknowledge, so the table is small) | one small scan per family |
| `peephole_shared_queue_oldest_available_age_seconds` | G | `family` | `min(available_at)` of queued rows, age taken on the database clock | uses `(status, available_at, created_at)` |
| `peephole_shared_queue_expired_leases` | G | `family` | count of leased rows with `lease_expires_at < now()` (crashed or stalled worker) | same index |
| `peephole_shared_preview_jobs_active` | G | `status` (5 non-terminal) | `count(*) ... WHERE status IN (...) GROUP BY status` | uses the status index |
| `peephole_shared_inflight_duplicate_jobs` | G | - | surplus active jobs sharing a `cache_key` among the non-terminal set (`SUM(n-1)` over groups with `n>1`) | the non-terminal set is small; `cache_key` is never output |
| `peephole_shared_inflight_duplicate_keys` | G | - | number of such groups | same |
| `peephole_shared_max_active_jobs_per_requester` | G | - | `max(n)` of active jobs grouped by requester | a single integer; no id |
| `peephole_shared_artifact_cache_entries` | G | - | `count(*)` of `peephole_preview_artifacts` with a statement timeout | table is purged on expiry; if the timeout fires the value is marked unknown |
| `peephole_shared_artifact_cache_expired_unpurged` | G | - | `count(*)` where `expires_at < now()` (index) | purge lag |

All of these are refreshed together by one collector run (section 8) and exported with their age (`peephole_collector_age_seconds{collector}`) so a stale value
is visible rather than silently wrong.

### 6.5 Host resources (`peephole_host_`, worker side)

| Metric | Type | Labels | Source | Status |
| --- | --- | --- | --- | --- |
| `peephole_host_sandbox_allocations` | G | - | `listOwnedAllocations().length` (reads one marker per live bundle) | collector |
| `peephole_host_sandbox_reserved_outside_bytes` | G | - | sum of marker reservations (needs a public read-only accessor; today the sum is private) | collector + small accessor |
| `peephole_host_bundles_free_bytes` | G | - | statfs of the bundles filesystem | collector |
| `peephole_host_disk_admission_headroom` | G | - | `hasAdmissionHeadroom(expectedJobOutsideBytes)` as 0/1 (the readiness rule, not a copy) | collector |
| `peephole_host_network_leases` | G | - | `listOwnedLeases().length`; capacity is the constant 16384 | collector |
| `peephole_host_sandbox_admission_total` | C | `result` admitted/refused_disk/failed | provisioner `allocate` | event; **needs a typed error** so a disk refusal is not recognised by message text |
| `peephole_maintenance_runs_total` | C | `task` (container, network, secret, credential, user_env, artifact_host, retired_bundle, cache_purge), `result` ok/error | maintenance tick | event |
| `peephole_maintenance_reaped_total` | C | `task` | size of what `reap()` returned / purge count | event |
| `peephole_maintenance_tick_age_seconds` | G | - | `MaintenanceHeartbeat` | collector |

Not proposed: the number of live containers from `runsc list` (it spawns a process); allocations and leases are the proxy. Per-bundle or per-lease series: never.

### 6.6 Process and readiness (process-local)

| Metric | Type | Labels | Source | Status |
| --- | --- | --- | --- | --- |
| `peephole_process_resident_memory_bytes`, `..._heap_used_bytes`, `peephole_process_uptime_seconds` | G | - | `process.memoryUsage()`, uptime | collector |
| `peephole_event_loop_delay_seconds` | G | `quantile` 0.5/0.99/max | `perf_hooks.monitorEventLoopDelay` over the last window | collector |
| `peephole_readiness_check_ok` | G | `check` (the 6 fixed names) | last result of each readiness check (needs a read-only accessor on `ReadinessProbe`; today only the log shows it) | collector + small accessor |
| `peephole_github_quota_remaining` | G | - | gateway quota state | collector |
| `peephole_github_cache_total` | C | `result` hit/miss/coalesced | gateway request cache | event (confirm in M4) |
| `peephole_build_info` | G | `version` | package version | constant |
| `peephole_metrics_scrapes_total`, `peephole_metrics_scrape_errors_total` | C | - | the metrics listener | event |

## 7. Baselines for the next features

### 7.1 Singleflight / in-flight build sharing (P2D Stage 2) and the Stage 1 recheck

The question is "how many builds does a burst of identical requests cause, and how long does the last requester wait". Quantities, all from section 6:

| Need | Metric(s) | How to compare before/after |
| --- | --- | --- |
| Work actually done per request | `worker_sandbox_allocation_seconds_count`, `worker_phase_duration_seconds_count{phase="install"}` and `{phase="publish"}`, per `worker_jobs_total{outcome="ok"}` | ratios per ready job: today with R identical requests and one worker the P2D measurement is 6/6/6, Stage 1 gives 1/1/1; Stage 2 must not increase it for different keys |
| How often the recheck saves a build | `worker_cache_recheck_total{result}` | reused share |
| User-visible latency | `preview_end_to_end_seconds` (needs M6) and `worker_queue_wait_seconds` | median and p95 from bucket deltas |
| Demand that sharing could serve | `shared_inflight_duplicate_jobs`, `shared_inflight_duplicate_keys` | non-zero only when identical requests overlap in time (sampled every collector run) |
| Control group | the same counters with distinct cache keys | must be unchanged |
| Not from the application | host disk writes, CPU | node-level tools; the P2D measurements used them |

Protocol: scrape before and after a run, compute counter deltas and histogram bucket deltas for the run window; the run itself (R requests, W workers) is defined by the
existing P2D harness. The metrics make the comparison repeatable in production-like runs without the benchmark harness; they do not replace controlled measurement.

### 7.2 Scheduling and back-pressure

| Question | Metric(s) |
| --- | --- |
| Is there a backlog, and how old is it? | `shared_queue_depth{family,state}`, `shared_queue_oldest_available_age_seconds{family}`, `worker_queue_wait_seconds` |
| Are workers saturated? | `worker_busy_ratio{family}`, `worker_loops{state}`, `worker_lease_duration_seconds` |
| Is work being lost or repeated? | `shared_queue_expired_leases`, `worker_lease_total{outcome}`, `worker_lease_recovered_total`, `worker_lease_renew_total{outcome="lost"|"error"}` |
| Where would a limit bite? | `host_disk_admission_headroom`, `host_bundles_free_bytes`, `host_sandbox_allocations`, `host_network_leases` against 16384, `host_sandbox_admission_total{result}` |
| Who is being turned away, in aggregate? | `admission_total{result="RATE_LIMITED"}`, `http_requests_total{status_class="5xx"}` |
| Fairness | `shared_max_active_jobs_per_requester` and `shared_preview_jobs_active`; a per-requester series is deliberately not offered |
| Does a limit hurt users? | `preview_end_to_end_seconds`, `http_request_duration_seconds` |

These are the inputs for deciding queue limits, per-requester concurrency and admission refusal; none of the decisions is taken here.

## 8. Cost and the collector model

- **Registry**: all series are created at construction from the catalogue; recording is a synchronous numeric increment or an array bucket increment, `O(1)`,
  allocation-free on the hot path, no I/O, no promise. The count of series cannot change at run time.
- **Size** (estimate): the v1 catalogue is on the order of 300-500 series, roughly 20-40 KiB of exposition text; the registry itself is a few KiB of numbers.
  The test fixes hard caps (600 series, 64 KiB output), so growth is a test failure and not a surprise.
- **Collector**: one timer (default 15 s) runs the database and host reads. Rules, the same as `ReadinessProbe`: each read has a timeout; at most one run is outstanding;
  a failed or timed-out read leaves the previous value and raises the age gauge; reads use the existing pool with one connection at a time and a statement timeout;
  the host reads (`listOwnedAllocations`, `listOwnedLeases`) are a handful of small file reads. The collector is not started when metrics are off.
- **Scrape**: renders the last values from memory; no database, no file access, no waiting; target well under 1 ms of CPU for the formatter on the sizes above
  (**estimate**, to be measured in M2).
- **Event cost**: the existing aggregator already runs for every worker event; the added HTTP instrumentation is one clock read and two increments per request.
- **Event-loop delay**: `monitorEventLoopDelay` has a small fixed overhead; sampling resolution is configurable and it is read once per collector run.

## 9. Failure isolation (product behaviour must not depend on metrics)

1. Every recording site goes through one wrapper (`safeRecord(() => ...)`, the same idea as `notifyActivity`): a throw is swallowed, nothing is awaited, no value
   returned to the caller is changed.
2. Recording never writes to a stream and never schedules work on the request path. The endpoint is pull-based, so there is no stream to back up (the
   back-pressure and `'error'` lessons apply to the listener only, section 4).
3. Collectors run off the request path with timeouts; a hung collector costs a stale value, not a stuck request. A collector cannot hold the pool: one connection, statement timeout.
4. The metrics listener is separate and fails separately: a bind error logs one fixed line and the service continues without metrics (metrics are not a startup
   condition); the listener has its own `'error'` handling; saturation returns 503 on the metrics port only.
5. `/healthz` and `/readyz` do not import the metrics module. Readiness stays a boolean answer from the same checks; the metrics only mirror its last result.
6. The feature flag is read once at start; with it off, no listener, no collector, no timer and no registry allocation beyond the existing worker aggregator.
7. Instrumentation that wraps existing calls (HTTP `handle`, the control-plane admission, `allocate`) must preserve return values, thrown errors and ordering exactly;
   the tests compare behaviour with and without it.

## 10. Information exposure rules (enforced by tests, not by convention)

- A metric name and a label name are literals in the catalogue. A label **value** is produced only by a function that maps its input into a closed set and
  returns a fixed fallback (`other`, `UNKNOWN`) otherwise. There is no code path that interpolates caller-supplied text into a series.
- Forbidden anywhere in the output: ids and subjects, owner/repository/commit, URLs, host names, filesystem paths, cache keys, error messages, process output,
  environment values, tokens. The renderer additionally rejects (and counts under `peephole_metrics_render_rejected_total`) any value or label that is not `[A-Za-z0-9_.:+-]`.
- Hostile-input tests feed every recording site with identifiers, paths, URLs, long strings and secret-looking values and prove that none of them appears in
  the output and that the series count does not change.
- The output is `text/plain`, never HTML; the listener sends no cookies and accepts no input.

## 11. Test strategy and completion criteria

Implementation is split into reviewable milestones; each ends with the checks in section 11.2. None starts before the owner approves this design.

| Milestone | Content | New product surface |
| --- | --- | --- |
| M1 | registry + Prometheus formatter over the existing worker snapshot (pure) | none exposed |
| M2 | loopback listener (default off), config validation, production wiring of the existing worker series, scrape counters | `PEEPHOLE_METRICS`, `PEEPHOLE_METRICS_PORT` |
| M3 | HTTP route classification and admission counters | instrumentation in `handle()` and the control planes |
| M4 | collector with the shared PostgreSQL gauges and process gauges, readiness mirror | read-only accessor on `ReadinessProbe`; the collector |
| M5 | host gauges (sandbox disk, leases, free bytes, headroom), maintenance series, typed disk-refusal error | small read-only accessors; one typed error |
| M6 | baseline additions: job duration, `recovered`, end-to-end latency from the database clock, duplicate-in-flight gauges | small change in the job store terminal update to return elapsed time |

### 11.1 Test layers

- **Unit/portable (every PR)**: registry (fixed series, no dynamic creation, increments, histogram cumulative and `+Inf == count`, immutability of snapshots);
  formatter conformance (parse the output back with a strict test parser; ordering, `# TYPE`/`# HELP`, escaping, seconds conversion, no NaN/Inf);
  the series and size caps; label mapping functions with hostile inputs; the route classifier over a corpus of real and hostile paths.
- **Failure isolation (every PR that adds a recording site)**: a recorder that throws, a getter that throws, a collector that throws or never settles, a clock that
  throws; assert the wrapped call returns the same value, throws the same error, and finishes in the same number of ticks; assert `/healthz` and `/readyz`
  answers are byte-identical with metrics on, off, failing and hung.
- **Listener**: loopback-only configuration refusal, `Host` check, methods and paths, one scrape at a time, timeouts, a client that never sends or never reads, 1000
  sequential scrapes with flat memory, an `'error'` on the socket does not escape, bind failure leaves the service running.
- **PostgreSQL (existing CI job)**: the collector queries against seeded rows (queued, leased, expired leases, duplicates, expired cache rows), correctness of each
  number, behaviour when the connection is closed or a statement times out (value kept, age grows, nothing thrown).
- **Contract regression**: the existing `/healthz` and `/readyz` tests unchanged and green; the readiness harness is re-run on a real host after M2 to confirm R0-R3 are unchanged with metrics on.
- **Real host (separate approval, after M2 and after M4)**: the listener is bound to `127.0.0.1` only (`ss`), the port is unreachable from outside, a scrape during an
  idle server and during a job, scrape time, the memory and event-loop delay with and without metrics, and the cleanup of the listener on shutdown.
- **No fake coverage**: tests for "cannot throw / cannot delay" must try to break the claim, as `AGENTS.md` requires.

### 11.2 Completion conditions (a milestone is done only when all hold)

1. format, lint, typecheck, `npm test`, build and the PostgreSQL CI job pass on the PR's final commit.
2. The series catalogue in this document and the registry definition agree (a test compares them), the caps hold, and the hostile-input tests pass.
3. `/healthz` and `/readyz` behaviour is shown unchanged with the feature on, off, failing and hung.
4. A review of the PR text and comments: no claim of "cannot delay/throw/leak" without the test that tries to break it.
5. Documentation: `docs/P3_OBSERVABILITY_INVENTORY.md` and `STATE.md` updated in the same PR; the catalogue table kept as the single source.
6. Real-host evidence for M2 and M4 as described, kept outside the repository and referenced in `STATE.md`.

## 12. Decisions needed from the owner

1. Prometheus text exposition with an in-house formatter, no new dependency (proposed) versus keeping JSON only.
2. Which consumer will exist (a self-hosted scraper or agent on the host, or none yet). Nothing here requires one.
3. Whether v1 covers only `static` previews fully (proposed) or also the full-stack and backend families' event series.
4. Whether the metrics listener may share the API process (it does today) and the intended shape if API and workers are split later (section 5).
5. Permission for the small supporting code changes listed in M4-M6: a read-only accessor on `ReadinessProbe`, a read-only accessor for reserved bytes, a typed disk-refusal
   error, and a job-store terminal update that returns the database-clock elapsed time.
6. Alerting rules and dashboards are out of scope; if wanted, they are a follow-up after the series exist.

## 13. Out of scope and risks

- Out of scope: distributed tracing, request/job correlation ids in metrics, log shipping, alert rules, dashboards, remote scraping, any external service.
- Risk: a shared gauge computed by several processes is misread as summable; mitigated by the `peephole_shared_` and `peephole_host_` prefixes and the documentation.
- Risk: HTTP instrumentation on the hot path; mitigated by the wrapper, the O(1) recording and the behaviour-equality tests.
- Risk: the end-to-end latency needs a change in the job store; kept in its own milestone and reviewed separately.
- Risk: operators expose the metrics port through the proxy; mitigated by loopback-only binding, the `Host` check, the refusal of non-loopback configuration and a real-host check.
- Not measured: the cost figures above are estimates until M2 measures them.
