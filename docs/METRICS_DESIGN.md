# Metrics endpoint design (proposal; nothing is implemented)

Status: design only, written at `main` `48319a3`. No product code, configuration, dependency or deployment changes with this document.
It builds on `docs/P3_OBSERVABILITY_INVENTORY.md`, `docs/READINESS_DESIGN.md` and the P2D documents. Every statement about the current code was read
from the source at that commit (revised after review: series counts are computed, performance figures are hypotheses to be measured in M2).

## 0. Summary and the decisions settled by the owner

Proposal: a **pull-based, in-process registry with a fixed series set**, rendered as Prometheus text exposition by a small in-house formatter, served from a
**separate loopback-only listener that is off by default** (a route on the API port is not used; `/healthz` and `/readyz` are untouched). Existing data is reused
first (worker log events and the aggregator in `services/preview-worker/workerMetrics.ts`, the loop activity trackers, the readiness probe, the allocator and
lease accessors). New instrumentation is added only where a question cannot be answered today. Database-derived and host gauges come from a **collector on a timer**
(bounded, timed out, one run outstanding, with its own freshness series); a scrape only reads memory. Recording is wrapped so that it cannot change the outcome of
a request, a job, a lease or a cleanup.

**Settled by the owner (this revision):**

1. Prometheus text exposition is adopted.
2. A fixed registry of our own and a light formatter are adopted. **No new runtime dependency.**
3. External collectors, Grafana and alerting are deferred; nothing here requires them.
4. v1 centres on the full execution metrics of **Static Preview**; full-stack and backend get the **common queue and worker-state series** first
   (queue depth, oldest age, expired leases, worker loop states), not their own event series.
5. The existing **single-process** structure stays. **Splitting the process is out of scope.** Section 5 still states the aggregation rules, so a later split does
   not silently produce wrong sums.
6. Minimal supporting code changes are allowed, but they are **separate, individually reviewable PRs** that come before the milestone that needs them (section 11.3),
   not part of the recording code.

**Corrections made in this revision (review items A-E):** every metric now has an explicit cross-process aggregation rule (section 5, no blanket "sum"); the series
count is computed, not estimated (567, not "300-500"; section 8); collector values distinguish *unknown* from *zero* and carry their own freshness (section 8.4);
performance statements are hypotheses to be measured in M2, not results (section 8.3); the isolation limits of a same-process listener are stated (section 9).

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

**Decided by the owner: option B, no new dependency.** Consumer: nothing is required to exist. A self-hosted Prometheus-compatible scraper or agent on the same host is the natural consumer; choosing and running one is a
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

### 4.1 Configuration (M2, implemented)

| Variable | Meaning |
| --- | --- |
| `PEEPHOLE_METRICS` | Only the exact value `1` turns the endpoint on. Unset, empty or `0` is silently off. Any other value (`true`, ` 1`, `01`) is off **and** logs `[peephole] metrics disabled (reason=FLAG_INVALID)`. |
| `PEEPHOLE_METRICS_PORT` | Required when on. Decimal digits only, 1024-65535, and different from the API, artifact-host and TLS-ask ports. Otherwise metrics stay off and one line names the reason (`PORT_MISSING`, `PORT_INVALID`, `PORT_CONFLICT`); the offending value is never printed. |
| host | **Not configurable.** The listener is always bound to `127.0.0.1`; no variable, option or argument can change it, and `PEEPHOLE_METRICS_HOST` is not read anywhere (a test scans the sources for any read of a host setting). |

The listener answers only `GET /metrics` (exact path, no query), requires `Host` to be `127.0.0.1:<port>` or `localhost:<port>` (else 421), refuses a request with a body (400), serves one scrape at a time (a second gets 503 with `Retry-After: 1`), allows 16 connections, 4 KiB of headers, 5 s for headers, request and response, and sends `Connection: close`. A render that fails or exceeds the byte limit is answered **500 with a fixed text**, never a 200 with a partial body.

Fixed log lines (no environment value, path or error message ever appears in them): `metrics disabled (reason=...)`, `metrics listening on http://127.0.0.1:<port>/metrics (loopback only)`, `metrics listener not started (code=<errno>)`, `metrics listener error (code=<errno>)` (at most once per process).

## 5. Process model and aggregation semantics

Today one Node process runs the API, all worker loops, maintenance, the artifact host and the TLS-ask server. That stays (settled). The P2D documents still describe
API and workers as separate processes, so this section defines what every series means **if several processes ever report**; it prevents a later split from
producing wrong numbers. Nothing in v1 implements multi-process behaviour.

Name prefixes carry the ownership: `peephole_` = measured by this process; `peephole_shared_` = state read from PostgreSQL (the same fact seen by every
process); `peephole_host_` = a resource of the host. Per-process identity is **not** a label (it would be a free-form value); a scraper's own target label
identifies the source.

**There is no rule "sum everything".** Each series follows exactly one of these rules (the catalogue in section 6 and the table below name the rule per metric):

| Rule | Meaning | Reason |
| --- | --- | --- |
| `sum` | add the values of all processes, per identical label set; histograms bucket by bucket together with `_sum` and `_count` (bounds are identical by construction) | counters and histograms count events that happened in exactly one process each |
| `sum-by-label` | add per identical label set, but only combine with the other series of the same family that the formula needs | a gauge that counts things in this process (`worker_loops{family,state}`, in-flight requests) |
| `ratio-of-sums` | never average ratios: compute numerator and denominator by `sum-by-label` first, then divide | `busy ratio = sum(loops{state="busy"}) / sum(loops{all states})`, which weights each process by its number of loops |
| `max` | the worst process is the answer | collector age (staleness), event-loop `max` |
| `oldest` | the minimum of a timestamp | `collector_last_success_timestamp_seconds` |
| `one-source` | the value is a fact about shared state; take it from **one** reporter (the one with the lowest `collector_age_seconds`); **never add or average** | `peephole_shared_*` |
| `host-one` | one value per host; take it from the process that owns the resource | `peephole_host_*` |
| `per-process` | observe each process separately; **do not add and do not average**; for a fleet-wide bound only `max` of the same series is meaningful | memory, heap, uptime, event-loop quantiles |
| `constant` | identical in all processes | `build_info`, `network_pool_capacity` |

Event-loop delay is exported as three gauges `quantile="0.5"`, `"0.99"` and `"max"` computed by the process over its last window. Quantiles of different processes
cannot be combined by sum or mean; only `max` of `quantile="max"` is a valid fleet statistic. Histogram-derived percentiles (`histogram_quantile`) are
**estimates from fixed buckets** (linear interpolation inside a bucket): the error is bounded by the bucket width, which is large above 10 s (bounds 10, 30, 60, 120,
300 s), so a p95 of install or build time can only be located within one bucket. They are not exact percentiles and the design does not rely on them as such.

| Family (metric names) | Rule |
| --- | --- |
| all counters (`*_total`) of sections 6.1, 6.3, 6.5, 6.6, 6.7 | `sum` |
| all histograms (`*_seconds` with `_bucket`) of sections 6.1-6.3 | `sum` |
| `peephole_worker_loops{family,state}`, `peephole_http_requests_in_flight` | `sum-by-label` |
| busy ratio of a worker family (derived in the query, not exported) | `ratio-of-sums` |
| `peephole_collector_age_seconds`, `peephole_event_loop_delay_seconds{quantile="max"}`, `peephole_maintenance_tick_age_seconds` | `max` |
| `peephole_collector_last_success_timestamp_seconds` | `oldest` |
| `peephole_collector_last_run_ok` | `min` (any failing process shows) |
| `peephole_shared_*` (queue depth, oldest age, expired leases, active jobs, duplicates, requester maximum, cache entries) | `one-source` |
| `peephole_host_*` gauges (allocations, reserved bytes, free bytes, headroom, leases) | `host-one` |
| `peephole_process_*`, `peephole_event_loop_delay_seconds{quantile="0.5"|"0.99"}` | `per-process` |
| `peephole_readiness_check_ok{check}` | `min` (any process not ready shows) |
| `peephole_github_quota_remaining` | `per-process` (each process has its own view of the gateway quota) |
| `peephole_build_info`, `peephole_host_network_pool_capacity` | `constant` |

With one process every rule collapses to "the value itself", which is why v1 can ship without any of this being exercised; the rules are written down so that the
catalogue cannot later be read with the wrong one.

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

The busy ratio of a family is **derived in the query** from this gauge (`sum(loops{state="busy"}) / sum(loops)`, section 5), not exported. The worker families other than `static` have no
event stream today (only the loop activity). v1 covers `static` jobs fully and the other two families by loop state and by the shared queue gauges (owner decision); their own event
series are not part of v1.

### 6.2 End-to-end latency (the user-visible number)

| Metric | Type | Labels | Source | Status |
| --- | --- | --- | --- | --- |
| `peephole_preview_end_to_end_seconds` | H | `result` ready_hit/ready_miss/failed | elapsed from job creation to the terminal state | **new, needs a database-clock elapsed value** |

Computing it with the worker's clock would break the cross-machine rule. The terminal-state update (`complete`/`fail` in the job store) can return
`now() - created_at` from the database in the statement it already runs; a cache hit at admission is observed there with `result="ready_hit"` and the elapsed time of the
admission itself. This needs a small, separate code change (milestone M6) and is called out in section 11.

### 6.3 API and admission (process-local; the API composition owns them)

| Metric | Type | Labels | Source | Status |
| --- | --- | --- | --- | --- |
| `peephole_http_requests_total` | C | `route`, `status_class` 2xx/3xx/4xx/5xx | `NodePreviewApiServer.handle` | event |
| `peephole_http_request_duration_seconds` | H | `route` (the 11 routes other than `healthz` and `readyz`), own bounds 0.005, 0.025, 0.1, 0.25, 0.5, 1, 2.5, 5, 10 s | same | event |
| `peephole_http_requests_in_flight` | G | - | same | event |
| `peephole_admission_total` | C | `family`, `result` (see below) | control planes | event |

`route` is a **closed set** chosen by matching the method and path shape, never the raw path: `healthz`, `readyz`, `auth_github_start`, `auth_github_callback`,
`auth_session`, `preview_jobs_create`, `preview_jobs_item`, `fullstack_previews_create`, `fullstack_previews_item`, `backend_runtimes_create`,
`backend_runtimes_item`, `github_gateway`, `other`. A path that matches nothing is `other`, so a scanner cannot create series. (The exact gateway paths are
confirmed in milestone M3.) `/healthz` and `/readyz` are counted like any route; their responses are not changed.

`result` for admission: `created_miss`, `created_hit`, `replay` (idempotent repeat), and one value per `PreviewApiErrorCode` that admission can raise
(`RATE_LIMITED`, `UNSUPPORTED_REPOSITORY`, `UPSTREAM_UNAVAILABLE`, `INVALID_REQUEST`, `UNAUTHORIZED`, `FORBIDDEN`, `NOT_FOUND`, `CONFLICT`, `INTERNAL_ERROR`,
`INVALID_TRANSITION`). The count of requests turned away by quota is therefore `result="RATE_LIMITED"`; no requester is named.

#### 6.3.1 M3 as implemented (HTTP and admission)

- **Where it hooks:** `NodePreviewApiServer` takes an optional `HttpRequestObserver` (`started`, then exactly one of `completed` or `aborted`); the static control plane's HTTP handler takes an optional `PreviewAdmissionObserver`. Both are `undefined` unless `PEEPHOLE_METRICS=1` was accepted, in which case the server attaches **nothing** to a request and the handler skips the branch. The wiring is `composeMetricsRuntime` (before the API starts) `->` `httpObserver: metrics.http`, `admissionObserver: metrics.admission`.
- **Route** is chosen at completion from the method and the *shape* of the pathname (the same `new URL(...).pathname` the server routes on; the query string and fragment are never read). Anything else, including a known path with a different method, a malformed URL and `/metrics`, is `other`. The shapes mirror the handlers' own; `tests/httpMetrics.test.ts` compares them with the real predicates.
- **Status class** is the status the server actually wrote (`response.statusCode` at `finish`), 2xx-5xx. A readiness 503 is `5xx` on `readyz`; authentication's 401 is `4xx` on the route being asked (authentication runs before routing, see 11.5).
- **A request that never completes a response is not counted as a response.** If the connection closes before the response finished (client abort, socket error, timeout), only the in-flight gauge goes back; it is not added to `requests_total` or the histogram, and it is never recorded as 2xx. There is no "aborted" series in this catalogue; whether one is worth its 1-13 series is an open question for a later milestone (it would change the budget in 8.1). The release is guarded to happen once and the gauge never goes below 0.
- **A clock failure costs only the duration.** The two clock reads are separate from tracking: if a read throws, is not finite or the end is before the start, the response is still counted, the in-flight release still happens exactly once (a once-guard over `finish`/`close`), and the histogram gets **no** observation for it (never a made-up 0 ms); the API response is untouched.
- **Duration** is measured with `performance.now()` (monotonic) from the request listener to `finish`; `healthz` and `readyz` are counted but not timed. A recorded value is not a promise about what the client saw (it ends when the response was handed to the socket).
- **Admission is counted in the static create handler**, once per `POST /v1/preview-jobs` that reaches it, with `family="static"`: `created_miss` (a new job that must be built, HTTP 202; this includes a job whose enqueue failed and was marked failed, because a job record was created), `created_hit` (a new job born ready from the artifact cache), `replay` (the Idempotency-Key was seen before, or lost the create race; nothing was created, no quota consumed) or the API error code (`INVALID_REQUEST` covers a missing key and a malformed body, `RATE_LIMITED`, `UNSUPPORTED_REPOSITORY`, `UPSTREAM_UNAVAILABLE`, `CONFLICT`, `INTERNAL_ERROR` for any non-control error). A request refused earlier (authentication 401, body too large) is an HTTP count only. `UNAUTHORIZED`, `FORBIDDEN`, `NOT_FOUND` and `INVALID_TRANSITION` cannot be raised by the create path: those four series exist and stay 0. Gets and cancels are not admission. The full-stack and backend control planes are not instrumented (static only in v1), and `createForOrchestration` (the worker-side child creation) is not a public admission and is not counted.
- **HTTP requests and jobs are different numbers**: N requests to the create route yield at most N admission results, and the sum of `created_miss` and `created_hit` is the number of jobs created.
- **Failure isolation:** every observer call is wrapped (`observeRequest`, `report`), the registry returns `false` instead of throwing, and the observers do no I/O and add no `await`. A throwing observer leaves responses byte-identical (tests). Isolation limits stay those of section 9.

### 6.4 Shared state from PostgreSQL (`peephole_shared_`, read by the collector)

| Metric | Type | Labels | Query shape (bounded, indexed) | Cost note |
| --- | --- | --- | --- | --- |
| `peephole_shared_queue_depth` | G | `family`, `state` queued/leased | `SELECT status, count(*) FROM <queue> GROUP BY status` (rows disappear on acknowledge, so the table is small) | one small scan per family |
| `peephole_shared_queue_oldest_available_age_seconds` | G | `family` | `min(available_at)` of queued rows, age taken on the database clock | uses `(status, available_at, created_at)` |
| `peephole_shared_queue_expired_leases` | G | `family` | count of leased rows with `lease_expires_at < now()` (crashed or stalled worker) | same index |
| `peephole_shared_preview_jobs_active` | G | `status` (5 non-terminal) | `count(*) ... WHERE status IN (...) GROUP BY status` | uses the status index |
| `peephole_shared_inflight_duplicate_jobs` | G | - | surplus active jobs sharing a `cache_key` among the non-terminal set (`SUM(n-1)` over groups with `n>1`) | the non-terminal set is small; `cache_key` is never output |
| `peephole_shared_inflight_duplicate_keys` | G | - | number of such groups | same |
| `peephole_shared_executing_duplicate_jobs` | G | - | jobs past `queued` (fetching, installing, building, publishing) beyond the first for the same `cache_key` (`SUM(n-1)`); queued followers are not counted, so with Singleflight on it stays 0 except in the bounded overlap of an expired or abandoned leader | added with Singleflight |
| `peephole_shared_executing_duplicate_keys` | G | - | number of such keys | same |
| `peephole_shared_queue_blocked_same_key` | G | - | runnable queued static rows with a leased sibling of the same valid cache key (live, or expired and not yet recovered); reported only when the process runs with `PEEPHOLE_QUEUE_SINGLEFLIGHT=1`, otherwise 0 because nothing is held back | added with Singleflight; a process with another setting is not seen |
| `peephole_shared_max_active_jobs_per_requester` | G | - | `max(n)` of active jobs grouped by requester | a single integer; no id |
| `peephole_shared_artifact_cache_entries` | G | - | `count(*)` of `peephole_preview_artifacts` with a statement timeout | table is purged on expiry; if the timeout fires the value is marked unknown |
| `peephole_shared_artifact_cache_expired_unpurged` | G | - | `count(*)` where `expires_at < now()` (index) | purge lag |

All of these are refreshed together by one collector run (section 8) and exported with their age (`peephole_collector_age_seconds{collector}`) so a stale value
is visible rather than silently wrong.

#### 6.4.1 M4 as implemented

**Collector model** (`services/observability/collector.ts`): one runner, three collectors `shared_db`, `process`, `readiness` (interval 15 s, timeout 5-10 s, always shorter than the interval). Nothing runs unless metrics are on **and** the listener is up (`start()` after a successful bind); `stop()` clears every timer and the event-loop sampling, **aborts the work in progress** (an `AbortSignal` per run), waits for it for at most 2 s and never throws. Per collector: one run at a time; a timeout counts `timeout`, keeps the previous values and aborts the run's signal; the slot is freed only when the work has really settled (work that ignores the signal keeps its slot, so no second run starts while it is unfinished; a late result is discarded). A failed run keeps the previous values and sets `last_run_ok 0`. **A result is committed atomically**: every value must name a gauge this collector owns, once, finite and non-negative, and the registry applies the whole step (`commitGauges`) or none of it; a rejected result is an `error` (never a success, never a freshness update) and changes nothing, not even the series it would have left unreported. A series a *successful* run does not report becomes unknown. A value older than 4 intervals is omitted; ages use the monotonic clock. The scrape path calls only `freshen()` (ages, omission and per-value expiry, memory only) and never a collector.

**Database contract** (`sharedStateCollector.ts`): one connection of the product pool (the pool's `connectionTimeoutMillis` of 5 s bounds the wait), one short transaction: `SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY` (first statement, per transaction only: the product's transactions keep their default isolation), `SET LOCAL application_name = 'peephole_metrics'`, `SET LOCAL statement_timeout = 3000`, `lock_timeout = 500`, `idle_in_transaction_session_timeout = 5000`; then six SELECTs. **Consistency:** under the default READ COMMITTED each statement would take its own snapshot and two statements could disagree (a job counted as queued in one and active in another); under REPEATABLE READ every statement of the read sees one snapshot (and `now()` is the transaction start), so the numbers of one run are mutually consistent as of one moment. That is the whole guarantee: values of different runs, and of different collectors, are not from the same moment, and nothing here is serializable across the product. A read-only REPEATABLE READ transaction takes no locks that block writers and cannot fail with a serialization error. Only SELECT and SET LOCAL (a test holds every statement to that allowlist; no `FOR UPDATE`). An 8 s budget is checked between statements. **Aborting:** statement/lock/idle timeouts are enforced by the server and cannot help if the connection itself stops answering, and a `Promise.race` timeout cancels nothing, so the transaction takes the run's abort signal and a 12 s client-side deadline: when either fires the **connection is destroyed** (`TransactionOptions`, an optional argument of `PgPoolDatabase.transaction`; absent for every product caller, whose behaviour is unchanged). A query in flight then fails, the server drops the session, and the pool never gets that client back, so `pool.end()` at shutdown cannot wait for a collector. In the normal path the connection is released by the pool wrapper on success, error and timeout. While the transaction runs its session shows `application_name = peephole_metrics` in `pg_stat_activity` (reverted at the end of the transaction), which is how a collector session is told from a product session; the number of sessions of a login role is never read as a number of collections.

**Definitions** (checked against the real tables, not assumed):
- `queue_depth{family,state}`: `queued` = status queued and `available_at <= now()` (runnable now); `delayed` = status queued and `available_at` still in the future (a released retry; not waiting work); `leased` = status leased with an unexpired lease. `cancelled` rows are not counted. `queue_expired_leases` = leased with `lease_expires_at <= now()`: the claim query hands those out again, so they count as runnable work.
- `queue_oldest_available_age_seconds` = now minus the oldest of (queued and available) and (leased and expired, from its lease expiry), the same `runnable_since` the worker's own queue-wait uses; **0 when nothing waits** (a real, observed zero).
- Families: `static` (`peephole_preview_queue`) and `fullstack` (`peephole_fullstack_queue`) have PostgreSQL queues. **The backend runtime queue is in memory** (`InMemoryBackendRuntimeQueue`), so `family="backend"` queue series stay unknown (omitted), not zero; the backend family appears only in `worker_loops`.
- `preview_jobs_active{status}`: jobs of `peephole_preview_jobs` whose stored status is one of the five non-terminal values. Job expiry is lazy (a job is marked failed or expired when someone reads it past `expires_at`), so a stale row can still count until then; the gauge says what is stored.
- Duplicates use the build **cache key** exactly as the control plane defines it: jobs sharing a `cache_key` among the active set, `inflight_duplicate_jobs` = surplus jobs (sum of n-1), `inflight_duplicate_keys` = groups with n > 1; cache hits are born `ready` and never count. `max_active_jobs_per_requester` is one integer; no requester id, cache key, job id or payload leaves a statement.
- Artifact cache: `entries` = rows with `expires_at > now()`, `expired_unpurged` = rows already expired (purge lag).
- `worker_loops{family,state}` counts the process's own loop trackers (five states, three families), a per-process fact never summed; a family without trackers is omitted.
- `readiness_check_ok{check}` mirrors `ReadinessProbe.snapshot()` (S4): 1/0 per fixed check name, omitted while unknown. **Two ages, not to be confused:** the age of the probe's own result (when `/readyz` last evaluated that check) and the age of the collector's last success (`collector_age_seconds{collector="readiness"}`, when the snapshot was last read). The probe is refreshed only when `/readyz` is polled, so a result is omitted once **it** is older than 60 s (4 intervals): exactly 60.000 s is still shown, 60.001 s is not. The limit is enforced **at scrape time** from the original result's age (each value carries its remaining life), not at the moment the collector ran, so a collector that keeps succeeding cannot keep a stale result alive, and the display never lags by a collection interval. With nobody polling `/readyz` the mirror becomes unknown after 60 s while the collector itself shows as fresh. The mirror runs no check and starts nothing in the probe.
- Process series come from `process.memoryUsage.rss()`, `memoryUsage().heapUsed`, `process.uptime()` and a `monitorEventLoopDelay` window that exists only between `start` and `stop` and is reset after each read (a window without samples is unknown).
- **Not in M4:** the GitHub quota and cache series (they need a gateway accessor and event counters) and the host collectors (M5).

**Rules that did not change:** shared gauges are `one-source` (never added across processes), per-process series `per-process`; stale or failed collection is never a zero.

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

#### 6.5.1 M5 as implemented

**Collectors** (same contract as 6.4.1: background only, one run at a time, a timeout keeps the slot until the work really ends, atomic commit, stale after 4 intervals, nothing exists when metrics are off):
- `host_sandbox` (interval 15 s, timeout 12 s) asks the allocator itself: `readAllocationReservation()` (S5a: allocation count, the reservation sum admission uses, free bytes of the bundles filesystem) and `readAdmissionHeadroom(expectedOutsideBytes)`, with the same `expectedOutsideBytes` provider readiness uses. The headroom flag is the allocator's decision, not a copy of its rule: **1** admits, **0** is the admission rule's own refusal (a typed `InsufficientHostDiskSpaceError`, S5b), and an error that prevents deciding **rejects the whole collection** (the older `hasAdmissionHeadroom`, which answers false for any error, is deliberately not used because it would turn unknown into 0). It never creates the bundles root, takes no lock, runs no host tool.
- `host_network` counts `NetworkLeaseManager.listOwnedLeases()` (the lease manager's own ownership rules; it takes the lease manager's lock for the duration of the listing, as the maintenance reaper does every tick, so it can wait for an allocator but never creates a lease, a namespace or a rule) and reports the constant pool size `NETWORK_POOL_SIZE`.
- `process` also reports `peephole_maintenance_tick_age_seconds`: `MaintenanceHeartbeat.ageMs()` (a read-only accessor added here) = time since the last tick **finished**, whether it succeeded or not.

**Sandbox admission** (`peephole_host_sandbox_admission_total{result}`): observed at `GVisorSandboxProvisioner.allocate` (both the static and the backend-runtime provisioner, which share the disk manager): `admitted` (the workspace was built), `refused_disk` (only the typed refusal, also inside an `AggregateError`) or `failed` (everything else, including a failure after the disk was granted and a tool's ENOSPC). **`refused_disk` means only that the disk admission rule refused; it does not say the failed attempt's resources were reclaimed.** Whether cleanup succeeded is visible in the allocation count, reserved bytes and retired-bundle state, not in this label (after the allocator fix #106 a refusal whose cleanup succeeds returns the original typed error; if cleanup also fails the typed error is still found inside the `AggregateError`). With metrics off `allocate` returns the very promise it always did.

**Maintenance** (`maintenance_runs_total{task,result}`, `maintenance_reaped_total{task}`): the tick starts all tasks at once and `Promise.all`s them; each task's promise is only watched, so values, rejections and ordering are unchanged (tested, and the order of the two helper arrays that production names by index is pinned). Nine tasks: `container`, `network`, `secret`, `artifact_host`, `cache_purge`, `database`, `credential`, `user_env`, `user_env_sweep`.
- A run is `ok` when its promise resolved, `error` when it rejected. The artifact-cache purge swallows its own failure (it logs and returns 0), so the log line it already writes is what marks that run `error`.
- **Removals are counted only from what a successful reaper returns** (the list of removed ids, or a count). A reaper that throws after removing some items reports no partial progress, so those removals are **not counted: the series is a lower bound**. An attempt is never counted as a removal. The network reaper returns nothing, so it has run counts and **no** removal series; the retired-bundle sweep happens inside the container reaper and is not reported separately, so it has no task of its own.

**Not in M5:** the GitHub collector and its series, and any change to what a reaper, the allocator or the lease manager does.

### 6.6 Process and readiness (process-local)

| Metric | Type | Labels | Source | Status |
| --- | --- | --- | --- | --- |
| `peephole_process_resident_memory_bytes`, `..._heap_used_bytes`, `peephole_process_uptime_seconds` | G | - | `process.memoryUsage()`, uptime | collector |
| `peephole_event_loop_delay_seconds` | G | `quantile` 0.5/0.99/max | `perf_hooks.monitorEventLoopDelay` over the last window | collector |
| `peephole_readiness_check_ok` | G | `check` (the 6 fixed names) | last result of each readiness check (needs a read-only accessor on `ReadinessProbe`; today only the log shows it) | collector + small accessor |
| `peephole_github_quota_remaining` | G | - | gateway quota state | collector |
| `peephole_github_cache_total` | C | `result` hit/miss/coalesced | gateway request cache | event (confirm in M4) |
| `peephole_build_info` | G | `version` | package version | constant |
| `peephole_metrics_scrapes_total`, `peephole_metrics_scrape_errors_total`, `peephole_metrics_render_rejected_total` | C | - | the metrics listener and renderer | event |

### 6.7 Collector freshness (process-local; always present once metrics are on)

| Metric | Type | Labels | Meaning |
| --- | --- | --- | --- |
| `peephole_collector_last_success_timestamp_seconds` | G | `collector` | wall-clock time of the last successful run; **omitted until the first success** |
| `peephole_collector_age_seconds` | G | `collector` | seconds since the last success on the monotonic clock; **omitted until the first success** |
| `peephole_collector_runs_total` | C | `collector`, `result` ok/error/timeout | runs by result; its zeros are real zeros |
| `peephole_collector_last_run_ok` | G | `collector` | 1 or 0 after the first run; omitted before |

`collector` is one of `shared_db`, `host_sandbox`, `host_network`, `process`, `readiness`, `github`. Rules for unknown, stale and failed values: section 8.4.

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
| Are workers saturated? | busy ratio per family, derived as `sum(worker_loops{state="busy"}) / sum(worker_loops)` (section 5), `worker_loops{state}`, `worker_lease_duration_seconds` |
| Is work being lost or repeated? | `shared_queue_expired_leases`, `worker_lease_total{outcome}`, `worker_lease_recovered_total`, `worker_lease_renew_total{outcome="lost"|"error"}` |
| Where would a limit bite? | `host_disk_admission_headroom`, `host_bundles_free_bytes`, `host_sandbox_allocations`, `host_network_leases` against 16384, `host_sandbox_admission_total{result}` |
| Who is being turned away, in aggregate? | `admission_total{result="RATE_LIMITED"}`, `http_requests_total{status_class="5xx"}` |
| Fairness | `shared_max_active_jobs_per_requester` and `shared_preview_jobs_active`; a per-requester series is deliberately not offered |
| Does a limit hurt users? | `preview_end_to_end_seconds`, `http_request_duration_seconds` |

These are the inputs for deciding queue limits, per-requester concurrency and admission refusal; none of the decisions is taken here.

## 8. Series budget, output size and cost

### 8.1 Series count (computed, not estimated)

The number of exposed lines is computed from the catalogue by counting **every label combination** and, for every histogram combination, its buckets, the
`+Inf` bucket, `_sum` and `_count`: `combinations x (finite bounds + 1 + 2)`. Worker histograms use the 15 existing bounds (18 lines per combination); the HTTP
histogram uses its own 9 bounds (12 lines per combination).

| Area | Series | Of which histogram lines | Introduced by |
| --- | ---: | ---: | --- |
| Worker, existing aggregator (25 counters + 7 histogram combinations x 18) | 151 | 126 | M1 |
| Process scrape counters and `build_info` | 4 | 0 | M2 |
| API and admission (52 request counters, 11 duration combinations x 12, in-flight, 13 admission results) | 198 | 132 | M3 |
| Shared PostgreSQL gauges (25), process gauges (6), readiness mirror (6), worker loops (15), freshness of 3 collectors (18) | 70 | 0 | M4 (as implemented, see 6.4.1) |
| Freshness of `host_sandbox` and `host_network` (12), 6 host gauges, 3 sandbox admission results, 18 maintenance run counters (9 tasks x 2), 8 removal counters, the tick age (1) | 48 | 0 | M5 (as implemented, see 6.5.1) |
| Still deferred: freshness of `github` (6) and the GitHub quota and cache series (4) | 10 | 0 | the GitHub change |
| Job duration (2 x 18), lease recovery, end-to-end latency (3 x 18) | 91 | 90 | M6 |
| **Total of the full v1 catalogue** | **572** | **348** | |
| Cumulative after M1 / M2 / M3 / M4 / M5 / M6 and the GitHub change | 151 / 155 / 353 / **423** / **471** / 562 / 572 | | |

M5 as implemented is **471** (the plan said 476): the freshness series exist only for the five collectors that are implemented, and the maintenance tasks are the nine the tick really runs (the plan listed eight, including a `retired_bundle` task that cannot be measured separately: its removal happens inside the container reaper and is not reported). The full-v1 total is therefore **572** (567 + 2 more maintenance tasks x 2 results + 1), still under the cap of 600 with a margin of 28.

The original plan counted 442 after M4. M4 as implemented is **423**: +3 for the `delayed` queue state (a queued row whose `available_at` is still in the future is not waiting work), -4 for the GitHub quota and cache series and -18 for the freshness series of the three collectors that do not exist yet (they would report `runs_total 0` for something that never runs). The 22 series move to M5 (host collectors) and to the GitHub change; the full-v1 total stays 567. The test asserts 423 against the catalogue and this marker.

<!-- series-count m1=151 m2=155 m3=353 m4=423 m5=471 m6=565 full-v1=575 cap=600 -->

Findings:

- The earlier estimate of "300-500 series" was **too low**: the computed maximum is **567**. Histogram lines are 61% of them (348), which is why the HTTP histogram has
  its own, smaller bound set and is kept to the 11 routes whose latency matters (`healthz` and `readyz` are counted but not timed).
- The hard cap of **600 series is kept, not relaxed**. It is a guard against drift, not a capacity figure (a scraper handles series by the million); 567 leaves a margin
  of 33 (5.8%), deliberately small: adding a series, a label value or a bound must change the catalogue **and** the documented total in the same PR, and a growth of
  more than 33 forces an explicit decision to raise the cap. The test asserts the exact total (the number above) and `total <= 600`.
- This is a **maximum**: samples that are unknown (section 8.2) are omitted, so a running process can expose fewer lines but never more.

### 8.2 Output size

With the longest label value of every family, 20-character values and 70-character `HELP` lines (stated assumptions), the worst-case exposition is about **60 KiB**
(sample lines 51.4 KiB, `HELP`/`TYPE` 8.6 KiB). A cap of 64 KiB would leave about 6% margin, so it is **replaced by 96 KiB**, derived as 1.6 x the worst case, not
chosen by feel. The renderer enforces it while writing: when the next line would exceed the cap it **stops and reports failure** (`OUTPUT_TOO_LARGE`); it never returns a
truncated body as a valid exposition. The series cap (600) remains the effective protection against growth; the byte cap is the second guard and a test requires the
worst-case render of the implemented catalogue to stay under 75% of it. Real sizes are measured in M2.

### 8.3 Cost: hypotheses to be measured, not results

None of the following has been measured; M2 measures all of it and the numbers go into this document.

- Recording is intended to be constant-time arithmetic on preallocated cells with no I/O and no promise. Whether it allocates, and how much, is **not claimed**.
- The registry's memory is expected to be small (hundreds of numbers plus label tables); the figure is a **measurement to take**, not an estimate to rely on.
- Rendering about 500 lines is expected to be a small fraction of a millisecond to a few milliseconds; the **time and the allocation of one render** are measured in M2, together
  with the event-loop delay with and without a scrape every second. A render cache of about 1 s (reuse the last rendered body) is the planned mitigation if a scrape flood is
  a concern; it is added only if M2 shows a need.
- The existing worker aggregator already runs for every worker event; the added HTTP instrumentation is two clock reads and a few increments per request, **to be measured** with
  and without it in M3.
- Percentiles taken from histograms are bucket estimates (section 5).

### 8.4 Collector model, freshness and unknown values

Collector-sourced series (everything under `peephole_shared_*`, `peephole_host_*`, the process and readiness gauges) obey these rules:

1. **Unknown is not zero.** A gauge has no value until its collector has succeeded once; until then the sample line is **omitted** (the family keeps its `# TYPE`/`# HELP`).
   A real zero (an empty queue) is exported as `0`. A consumer can therefore tell "no data" from "nothing there". A failed first run never produces a value.
2. **Freshness is exported per collector** (enumerated: `shared_db`, `host_sandbox`, `host_network`, `process`, `readiness`, `github`):
   `peephole_collector_last_success_timestamp_seconds{collector}` (wall clock, for humans; omitted until the first success),
   `peephole_collector_age_seconds{collector}` (monotonic clock, `now - last success`; omitted until the first success),
   `peephole_collector_runs_total{collector,result}` with `result` `ok`, `error` or `timeout` (a counter: its zeros are real),
   `peephole_collector_last_run_ok{collector}` (`1`/`0` after the first run, omitted before).
3. **Stale values are not served as current.** Each collector has an interval (default 15 s). A value older than `4 x interval` (60 s by default) is **omitted**, exactly as if it
   were unknown, while the age gauge keeps growing and `last_run_ok` shows the failure; between `1 x` and `4 x` the last good value is served and the age says how old it is.
4. A failed or timed-out run **keeps the previous value** (until rule 3 applies), increments the matching run counter, and never writes zero or a partial result. A collector that reads several
   facts either commits all of them or none.
5. **Clocks**: ages are measured with the process's monotonic clock; durations that cross machines (age of the oldest queued job) are computed **by the database in the query**, as the
   queue wait already is. The wall-clock timestamp exists only for display.
6. The counters and histograms recorded by events are not collector-sourced; their zero is a real zero from process start.

## 9. Failure isolation (product behaviour must not depend on metrics), and its limits

Rules:

1. **No I/O and no `await` is added to a product path.** A recording site is a synchronous call that does arithmetic on preallocated cells. Where a product function is `async`,
   the instrumentation uses values that already exist (a timestamp read before and after, a result already in hand) and does not introduce a new suspension point; the tests
   compare the number of event-loop turns and the order of effects with and without instrumentation.
2. Every recording site goes through one wrapper (`safeRecord(() => ...)`, the idea of `notifyActivity`): a throw is swallowed, nothing is awaited, and no value, error or ordering
   seen by the caller changes. A recording failure never changes a response, a job result, a lease, a cleanup or a shutdown.
3. Recording never writes to a stream and never schedules work on the request path. The endpoint is pull-based, so there is no stream to back up (the back-pressure and
   `'error'` lessons of `AGENTS.md` apply to the listener only, section 4).
4. Collectors run off the request path with timeouts; a hung collector costs a stale (then omitted) value, not a stuck request. A collector holds at most one pool connection with a
   statement timeout.
5. The metrics listener fails separately: a bind error logs one fixed line and the service continues without metrics (metrics are not a startup condition); saturation returns 503 on the
   metrics port only; the listener has its own `'error'` and `'clientError'` handling.
6. `/healthz` and `/readyz` do not import the metrics module. Readiness stays a boolean from the same checks; the metrics only mirror its last result.
7. With the feature off there is no listener, no collector, no timer and no registry allocation beyond the worker aggregator that already exists.
8. Instrumentation that wraps existing calls (HTTP `handle`, admission, sandbox `allocate`) preserves return values, thrown errors and ordering exactly.

**Limits that remain, stated plainly.** A separate listener is a separate *socket*, not a separate *process*. It shares the event loop, the heap and the CPU quota of the product process
(single-process structure is settled). Therefore:

- A CPU-heavy render, a scrape flood or a bug in the metrics code **can** delay the product by occupying the event loop or the memory, even though it cannot change a result by
  throwing. The mitigations are structural (one scrape at a time, a bounded output, a bounded series set, a short render, optionally a rendered-body cache), not a guarantee of zero impact;
  M2 measures the event-loop delay with and without scraping and the result is written down, whatever it is.
- A metrics memory leak would grow the product's heap; the fixed series set and the tests that exercise 1000 scrapes with a flat heap are the guard, again not a proof.
- Full isolation would need a separate process, which is out of scope for this work.
- The claim in the code comments and PR text is therefore "recording cannot change a product result", never "cannot delay" or "has no cost" (the `AGENTS.md` rule: such claims need a
  test that tries to break them, and this one cannot be fully proven in one process).

### 9.1 Failure-isolation verdict for M2 (what happens to the product, and the test that shows it)

`composeMetricsRuntime`, `start()` and `stop()` never throw and never reject; the production server calls them without a surrounding `try`, so this table is the whole contract.

| Situation | Effect on server start-up and operation | Effect on shutdown | Shown by |
| --- | --- | --- | --- |
| feature off (default) | nothing is created: no listener, no timer, no registry | none | `metricsRuntime.test.ts` "off by default" (a counting server factory, `vi.getTimerCount()`, a refused connection) |
| bad flag, missing or invalid port, port equal to another listener | metrics stay off; one fixed log line; start-up continues | none | `metricsRuntime.test.ts` "a bad configuration", `metricsConfig.test.ts` |
| port already in use or any listen error | metrics stay off; one fixed log line with the errno; start-up continues | `stop()` resolves | `metricsRuntime.test.ts` "a port that is already taken" |
| listener does not come up within `startTimeoutMs` (3 s) | `start()` gives up with the fixed code `START_TIMEOUT`; server start-up does **not** wait for it (`void metrics.start()`, the server's own lifecycle is unchanged); a listen callback that arrives later closes itself | none | `metricsServer.test.ts`, `metricsRuntime.test.ts` "start and stop race" |
| shutdown while the start is pending | the pending start ends with `STOPPED`; no listener appears afterwards; `stop()` returns at once | none | same |
| metrics disabled or badly configured | the package version file is **not** read (the version is a provider called only after the configuration is accepted) | none | `metricsRuntime.test.ts` "a disabled runtime reads nothing" |
| hostile or throwing environment, throwing logger | metrics off, start-up continues | none | `metricsRuntime.test.ts` |
| render fails, throws, or exceeds the byte limit | that scrape gets 500 with a fixed body; the next scrape recovers; the failure is counted; API and workers are untouched | none | `metricsServer.test.ts` "render failures", `metricsRuntime.test.ts` "failures stay inside" |
| worker snapshot is garbage | the affected families are unknown (declared, no samples); the scrape is still a complete 200 | none | `metricsRuntime.test.ts` |
| listener `'error'` while running | **Policy: record and continue.** One fixed log line (`code=<errno>`, at most once per process). The listener is neither closed, disabled nor restarted by this module, so whether it still serves depends on what Node does after that error; no stronger guarantee is claimed. The product is unaffected | none | `metricsServer.test.ts`, `metricsRuntime.test.ts` |
| stalled, slow, oversized or many clients | cut off by timeouts and limits; other scrapes and the product are not affected | `stop()` is bounded (about 2 s) and closes held connections | `metricsServer.test.ts` |
| `/healthz`, `/readyz` | byte-identical answers with metrics off, on, failing and with a held connection; `/metrics` on the API port is 404 | none | `metricsRuntime.test.ts` "do not change" |
| request/admission observer throws or the registry rejects a value | the response is unchanged (observer calls are guarded); the value is dropped | none | `httpMetricsServer.test.ts` "recording failures", `admissionMetrics.test.ts` |
| client disconnects mid-request, handler throws, many aborted requests | in-flight returns to exactly 0 once per request; no response is counted for an aborted one; an exception that the server answers with 500 is a counted 5xx | none | `httpMetricsServer.test.ts` "in-flight and aborted requests" |
| shutdown | the listener is closed right after the final worker snapshot and before the API stops; the port is free again; `stop()` is idempotent | bounded, never throws | `metricsRuntime.test.ts`, `productionMetricsWiring.test.ts` |

Not isolated, as section 9 says: the listener shares the event loop, heap and CPU of the product process (measured in `docs/METRICS_M2_MEASUREMENTS.md`).

## 10. Information exposure rules (enforced by tests, not by convention)

- A metric name and a label name are literals in the catalogue. A label **value** is produced only by a function that maps its input into a closed set and
  returns a fixed fallback (`other`, `UNKNOWN`) otherwise. There is no code path that interpolates caller-supplied text into a series.
- Forbidden anywhere in the output: ids and subjects, owner/repository/commit, URLs, host names, filesystem paths, cache keys, error messages, process output,
  environment values, tokens. The renderer additionally rejects (and counts under `peephole_metrics_render_rejected_total`) any value or label that is not `[A-Za-z0-9_.:+-]`.
- **Two layers at the output boundary.** The generic formatter (`renderPrometheus`) is a pure function that checks that a snapshot is *well formed*: the snapshot schema, names and
  characters, finite numbers, consistent histograms, and that no name appears twice on the wire (a histogram `x` also owns `x_bucket`, `x_sum` and `x_count`, so a gauge `x_sum`
  from another source collides; `combineSnapshots` refuses the same collision). It cannot know what the product may expose. The **trusted renderer**
  (`createMetricsRenderer(definitions)`) is the product boundary: it renders only if every family, type, help text, label name, histogram bound set and **every label value** is exactly the one
  in the fixed catalogue, otherwise the whole render fails with `UNREGISTERED` and no text is returned. A label value that merely has valid characters is not enough.
- Hostile-input tests feed every recording site with identifiers, paths, URLs, long strings and secret-looking values and prove that none of them appears in
  the output and that the series count does not change.
- The output is `text/plain`, never HTML; the listener sends no cookies and accepts no input.

## 11. Milestones, test strategy and completion conditions

### 11.1 Milestones (each its own PR; none starts before the previous one is reviewed)

| Milestone | Content | Series after |
| --- | --- | ---: |
| M1 | fixed-series registry (Counter, Gauge, Histogram), the adapter over the existing `workerMetrics` snapshot, the Prometheus text formatter, series and output limits; **pure code, not wired into the product** | 151 |
| M2 | loopback listener (off by default), configuration validation, production wiring of the existing worker series, scrape counters, `build_info`; **measurement of registry memory, render cost and event-loop effect** | 155 |
| M3 | HTTP route classification and admission counters (`static` only in v1) | 353 |
| M4 | collector, shared PostgreSQL gauges (queue and job state; the backend family has no PostgreSQL queue), process gauges, worker loops, readiness mirror, freshness of the three collectors that exist (requires S4, #101) | 423 (design: 442, see 8.1) |
| M5 | host gauges (sandbox disk, leases, free bytes, headroom), sandbox admission, maintenance series (needs S5a #103 and S5b #104) | 471 (design: 476, see 8.1) |
| M6 | baselines for the next features: job duration, lease recovery, end-to-end latency (database clock), in-flight duplicates (the M4 gauges) | 562 (as implemented, see 6.6) |

### 11.2 Test layers

- **Unit/portable (every PR)**: registry (series fixed at construction, no dynamic creation, counters monotonic, gauges unknown until set, histograms cumulative with `+Inf == count`,
  snapshot immutability); formatter conformance (the output parsed back by a strict test parser; `# TYPE`/`# HELP` once per family, escaping, seconds conversion, no `NaN`/`Inf`
  sample values, deterministic order); the series cap and output cap (an exact fit passes, one byte more fails, and a failure never yields a partial exposition); label mapping
  functions and the route classifier with a corpus of real and hostile inputs.
- **Failure isolation (every PR that adds a recording site)**: a recorder, a getter, a clock, a collector that throws or never settles; the wrapped call returns the same value, throws the
  same error, performs the same effects in the same order, and takes the same number of event-loop turns. `/healthz` and `/readyz` answers are byte-identical with metrics on, off,
  failing and hung.
- **Listener (M2)**: loopback-only configuration refusal, `Host` check, methods and paths, one scrape at a time, timeouts, a client that never sends or never reads, many sequential scrapes with
  a flat heap, a socket `'error'` that does not escape, bind failure leaves the service running.
- **PostgreSQL (M4, existing CI job)**: collector queries against seeded rows (queued, leased, expired leases, duplicates, expired cache rows): each number correct; a closed connection or a
  statement timeout keeps the old value, then omits it after `4 x interval`, and never writes zero.
- **Contract regression**: the existing `/healthz` and `/readyz` tests stay unchanged and green; the readiness harness (R0-R3) is re-run on a real host after M2 with metrics on.
- **Real host (separate approval, after M2 and M4)**: bound to `127.0.0.1` only (`ss`), unreachable from outside, scrape idle and during a job, measured scrape time, registry memory and
  event-loop delay with and without metrics, listener closed on shutdown.
- Tests for "cannot change a result" must try to break the claim, as `AGENTS.md` requires.

### 11.3 Supporting code changes are separate PRs

The following small changes are allowed by the owner but are **not** bundled with recording code. Each is its own PR with its own tests, reviewed and merged before the milestone that uses it,
and each leaves product behaviour unchanged:

| Support PR | Change | Needed by |
| --- | --- | --- |
| S4 | read-only accessor for the last result of each `ReadinessProbe` check (no new check, no change to the boolean) | M4 |
| S5a | read-only accessor for the reserved outside bytes of the sandbox disk manager (today the sum is private) | M5 |
| S5b | a typed error for "insufficient host disk space" in `createAllocation`, so a refusal is not recognised by message text | M5 |
| S6 | job-store terminal update (`complete`/`fail`) returning the elapsed time computed by the database clock | M6 |

**S5a as implemented:** `LoopbackSandboxDiskManager.readAllocationReservation()` (optional on the `SandboxDiskManager` interface) returns `{ allocations, reservedOutsideBytes, freeBytes }`: the number of owned, marker-bearing allocations, the sum of their markers' `reservedOutsideBytes` (the same `sumMarkers` admission uses, so the value moves exactly with the admission boundary: a test shows `hasAdmissionHeadroom` flipping at `hard + reserve + outside + reservedOutsideBytes`), and `bavail x bsize` of the bundles filesystem from the same `statFilesystem`. It is read-only: it never creates the bundles root (a missing root rejects), takes no allocation lock (so it never waits for or delays an allocation), runs no host tool and changes no state. A read racing a concurrent create or destroy can fail once without anything being wrong, so, like `hasAdmissionHeadroom`, one retry decides; a persistent error rejects and the caller treats the value as unknown, never as 0. Retired (`.peephole-destroying-*`) and in-construction directories are not allocations and are not counted; a Peephole-shaped directory with a corrupt marker rejects (fail closed), as the allocator does.

**S5b as implemented:** `InsufficientHostDiskSpaceError` (in `sandboxDisk.ts`) is what `assertFreeSpace` now throws instead of a plain `Error`; the message is byte-for-byte the old one, `name` stays `"Error"`, and the numbers (`availableBytes`, `requiredBytes`) are fields. `isInsufficientHostDiskSpace(error)` is true for it and for an `AggregateError` that contains it (to depth 3): `createAllocation` wraps the original error in an `AggregateError` when the cleanup of the half-made bundle also fails. It is false for anything else, **including a plain error whose text says the same thing or a tool's "No space left on device"**: only the admission rule's own refusal is a refusal; a failing `fallocate` is a failed allocation. The refusal conditions (`hard + reserve + outside + reserved`) are unchanged and re-asserted. **Fixed separately (`fix/sandbox-disk-allocation-cleanup-lock`):** a failure after the bundle was published used to call `destroyAllocation()` from inside the allocation lock; the lock is not re-entrant, so the cleanup waited for the 10 s lock timeout and the caller got an `AggregateError` with a bundle left behind. The cleanup now runs under the lock `createAllocation` already holds (ownership proofs, workspace safety proof, retirement by rename) and the slow recursive removal runs after the lock is released; the original error is returned when cleanup succeeds, and both errors when it does not.

**S4 as implemented:** `ReadinessProbe.snapshot()` returns a fresh, deeply frozen `{ shuttingDown, ready, checks: [{ name, state: ok|failing|unknown, ageMs }] }` from results the existing `evaluate` already produced. It runs no check, starts no timer and never touches the cache, the timeouts, the log or the answer of `isReady()`. A check that has not finished an evaluation is `unknown` (not failing); a thrown, timed-out or still-outstanding check is `failing`, exactly as `/readyz` judges it. During shutdown `ready` is `false` and `shuttingDown` is `true` at once (as `isReady()`), results of an evaluation that finishes after shutdown began are not recorded (as the cache), and earlier results stay as they were. Tests: `tests/readinessSnapshot.test.ts`.

### 11.4 Completion conditions (a milestone is done only when all hold)

1. format, lint, typecheck, `npm test`, build and the PostgreSQL CI job pass on the PR's final commit.
2. The implemented catalogue and the documented totals agree (a test checks the M1 total and the cap against the marker in section 8.1), the caps hold, and the hostile-input tests pass.
3. `/healthz` and `/readyz` behaviour is shown unchanged with the feature on, off, failing and hung.
4. A review of PR text and comments: no claim of "cannot delay/throw/leak" without the test that tries to break it, and no performance figure that was not measured.
5. `docs/P3_OBSERVABILITY_INVENTORY.md` and `STATE.md` are updated in the same PR; this document's catalogue stays the single source.
6. Real-host evidence for M2 and M4 as above, kept outside the repository and referenced from `STATE.md`.

### 11.5 M2 real-host verification plan (not run; needs the owner's approval)

Purpose: confirm on a real Linux host what the portable tests cannot: the listener next to the real production server, real loopback and interface behaviour, and the cost with real workers. Nothing here needs AWS, a hosted service, a deployment or a system-wide install.

**Approval needed (minimum):** the same host setup as the P4D readiness run (an isolated root-owned clone at the exact commit, a test parent and rootfs, the existing `pgtest` with a dedicated empty database and a login-only role, the verified `runsc` not installed system-wide, temporary `net.ipv4.ip_forward=1`, and the owner-approved empty netfilter tables if the host was just booted); the real server child started by `tests/realServerReadiness.test.ts`; `PEEPHOLE_METRICS=1` and a free port in the child environment only. No change to `.wslconfig`, packages, hosts or firewall rules.

**Steps (one run, no retry, host snapshot before and after):**

1. Re-run R0-R3 with the metrics endpoint **off** (the unchanged contract) and with it **on**: every scenario must give the same verdict and the same evidence codes. A difference is a FAIL of M2, not a flake to retry.
2. With the server running and metrics on: `ss -ltnp` shows exactly one new listener, on `127.0.0.1:<port>` and nothing on `0.0.0.0`/`::`; a connection to the host's other interface addresses on that port is refused; `GET /metrics` from the host answers 200 with the strict parser accepting it; `Host` other than the loopback name gets 421.
3. Scrape idle, then during the R2 phase and during shutdown: no 5xx except the documented busy 503; `peephole_metrics_scrapes_total` rises by the number of scrapes; the `peephole_worker_*` families are present and unknown-free.
4. Failure injection that is safe on a real host: start a second server with `PEEPHOLE_METRICS_PORT` equal to a port in use and check that it starts, serves `/healthz` and `/readyz` and logs the fixed line; start with `PEEPHOLE_METRICS=true` and check the fixed `FLAG_INVALID` line.
5. SIGTERM: the listener is gone and the port reusable after exit; the exit code stays 0; residue counters stay 0 (the R3 contract).
6. Cost with real workers: the same ON/OFF comparison as the portable one, with the real server and a sampled event-loop delay; recorded next to the portable numbers. Real-host-only quantities: scrape cost while jobs run, behaviour under the real worker event rate, and RSS of the real process.

**Harness support (implemented, `tests/support/metricsObservation.ts`, opt-in `PEEPHOLE_B2_METRICS_MODE=off|on` on `tests/realServerReadiness.test.ts`):** the R0-R3 flow and verdicts are unchanged; observations are separate evidence lines (`peephole-b2-metrics-observation/v1`, fixed codes, numeric details). `off` checks that the metrics port is refused, has no listener and the server logs nothing about metrics. `on` checks the log line, a single `127.0.0.1` IPv4 listener (from `/proc/net/tcp*`), refused connections to the host's other interface addresses (**from the host itself only; this is not an external-machine test**), the strict exposition (16 families, 155 samples, version, no forbidden value), one counter step per scrape, Host/method/API-port behaviour, `/readyz` still 503 during R2, port reclaimed after each SIGTERM, then two sequential failure injections (port held by the harness, `PEEPHOLE_METRICS=true`).

**First real-host run (2026-12-31, PR #99 head `454df19`, evidence `P5-METRICS-M2-REAL`, kept unchanged):** R0-R3 identical with the endpoint off and on; 23 of 24 on-observations passed. The one FAIL, `ON_API_PORT_NO_METRICS`, was a wrong expectation of the harness (it expected 404; the real API answered 401). Cause, shown by `tests/apiPortMetricsExposure.test.ts` against the real router and session authentication: `NodePreviewApiServer` resolves the requester before it routes, so an unauthenticated request to any path other than the public ones (`/healthz`, `/readyz`, the login routes) is 401 whether or not the path exists; an authenticated unregistered path, `/metrics` included, is 404. The product order was not changed. The real-host response **body was not stored**, so that run established "401, no exposition served" only; the corrected criterion below applies to later real runs (the harness now uses it): `/metrics` on the API port must be answered **exactly as an unregistered path is** (same status 401 or 404, same content type, same body, JSON) and must not look like an exposition; "not 200" alone is never a pass. The extra real-host observation of the API port is listed for the M4-and-later integration run.

**Stop criteria:** any non-loopback listener, any 200 with an incomplete exposition, any change of an R0-R3 verdict, any residue, any unexpected process. Evidence is kept outside the repository (folder, `RESULTS.md`, raw logs, `SHA256SUMS.txt`), and no secret, connection string or path is stored.

## 12. Decisions: settled and still open

Settled by the owner (section 0): Prometheus text; own fixed registry and light formatter; no new runtime dependency; no external collector, Grafana or alerting for now; v1 centred on Static Preview
with common queue and worker-state series for full-stack and backend; the single-process structure stays and splitting it is out of scope; minimal supporting changes are allowed but reviewed
separately (section 11.3).

Still open (none blocks M1):

1. Whether the render cache of about 1 s is wanted (decided in M2 from the measurement).
2. Whether the full-stack and backend families get their own event series after v1.
3. Which consumer, if any, will scrape the loopback listener (a local agent is the natural choice; not decided here).
4. The bucket bounds above 10 s are coarse; refining them would change the existing aggregator's contract and is not proposed now.

## 13. Out of scope and risks

- Out of scope: distributed tracing, request/job correlation ids in metrics, log shipping, alert rules, dashboards, remote scraping, any external service, splitting the process.
- Risk: the listener shares the product process (section 9). Mitigated structurally and measured in M2; not eliminated.
- Risk: HTTP instrumentation on the hot path. Mitigated by the wrapper, no new suspension points, and the behaviour-equality tests.
- Risk: the end-to-end latency needs a change in the job store; kept in its own support PR (S6) and milestone (M6).
- Risk: operators expose the metrics port through the proxy. Mitigated by loopback-only binding, the `Host` check, the refusal of non-loopback configuration and a real-host check; the proxy
  configuration is not tracked in this repository, so "the proxy does not expose it" is not asserted.
- Risk: the cap of 600 series is tight (567 used). That is intended: growth must be a visible decision.
- Not measured: registry memory, render time, event-loop effect (all M2).

**S6 as implemented:** `PreviewJobStore.update(jobId, update, onTerminal?)` takes an optional observer. It is called at most once, after the update committed, only when the stored status really moved from an active status (`queued`..`publishing`) to `ready` or `failed` (`terminalTransitionOf`); never for progress, an unchanged job, a replay of a finished job, a rejected transition or a rolled-back transaction. The PostgreSQL store adds one `CASE` expression to the `RETURNING` of the `UPDATE` it already runs (no extra query): the elapsed time is `clock_timestamp() - queue.created_at` of the job's `peephole_preview_queue` row (created with `now()` in the admission transaction), so only the database clock is used; the job row's `created_at` is the API's clock and is deliberately not used. With no queue row (or any non-finite or negative value) `elapsedMs` is absent: unknown, never 0. The in-memory store reports the transition without a duration. An observer that throws is swallowed. Existing callers pass no observer and see no change.

**S6 correction (before merge):** the elapsed value is no longer clamped with `GREATEST(0, ...)`: a negative value (a database clock that went back, a queue row dated in the future) is returned raw and treated as unknown by the store, so a measured 0 and an unknown value are different. The calculation is part of the `UPDATE ... RETURNING` only when an observer was passed **and** the update really moves an active job to `ready` or `failed`; without an observer, for progress, and for a replay of a finished job the statement is the plain `RETURNING *` (no queue read, no clock read).

### 6.6 M6 as implemented

**Series: +91, 562 in total** (cap 600, margin 38; 572 with the GitHub change). Job duration 2 x 18 = 36, lease recovery 1, end-to-end latency 3 x 18 = 54. The 10 GitHub quota and cache series are **not** part of this change.

- `peephole_worker_job_duration_seconds{outcome}`: the aggregator (`workerMetrics.ts`, the only aggregator) now observes the `durationMs` of `job_completed` (ok) and `job_failed` (failed), the worker's monotonic clock, same 15 bounds. A job without a valid duration is counted in `jobs_total` but not in the histogram (unknown, never 0). A job finished by **reusing a cached artifact** is an `ok` job with no build phases: it is told apart by `cache_recheck_total{result="reused"}` and by `phase_duration_seconds{phase="build"}` not moving, not by a label (no series were added for it).
- `peephole_worker_lease_recovered_total`: counts `lease_acquired` events whose `recovered` is literally `true`.
- `peephole_preview_end_to_end_seconds{result}` (`previewLatencyMetrics.ts`): observed by `PreviewControlPlane` through the optional observer attached with `setLatencyObserver` (never attached when metrics are off, so no store update carries an observer and no clock is read).
  - `ready_miss`: a queued job that became ready (a build, or a reuse by the worker). The elapsed time is the S6 value (database clock, queue row creation to the terminal update).
  - `failed`: a job that became failed for any reason, including its deadline and an abandoned or recovered lease. Same S6 value.
  - `ready_hit`: a job admitted as a cache hit, observed once by the request that created it (an idempotent replay returns the existing job and is not counted). Its value is the monotonic time of the admission itself in this process.
  - Not observed: progress, cancellation, expiry, a rejected or repeated completion or failure, a job that is already terminal, an update that rolled back. When the duration is unknown (no queue row, no database clock in the store, an invalid value) the job is **not** observed at all: no made-up 0, and no extra series to count the unknowns.
  - Only the static family's control plane is observed in v1 (decision of the design); the full-stack control plane is not.
- **Duplicate in-flight work (M4, checked, nothing new):** `peephole_shared_inflight_duplicate_jobs` is, among the active jobs (queued to publishing) at the moment of the shared-state read, the number of jobs beyond the first for each cache key (`sum(n - 1)`), i.e. the redundant builds that are in flight; `peephole_shared_inflight_duplicate_keys` is the number of cache keys that have more than one active job. Both are gauges of the last read (sampled every collector interval, omitted when stale), not a count of how many duplicate builds ever ran. How many builds were really executed against jobs that became ready is `worker_phase_duration_seconds_count{phase="build"}` against `worker_jobs_total{outcome="ok"}` (a reuse by the worker is `cache_recheck_total{result="reused"}`). These are inputs of the Singleflight baseline (`docs/SINGLEFLIGHT_BASELINE_PLAN.md`).
- **Histogram percentiles are estimates.** A quantile computed from these buckets (`histogram_quantile`) interpolates inside a bucket and is only as precise as the bucket edges (5 ms ... 300 s, roughly a factor 2 to 2.5 apart); it is never a measured value.

**6.6 corrections before merge (M6):**

- **The three results do not share a starting point and must not be compared as one end-to-end latency.** `ready_hit` is the time the API spent admitting a cache hit (a monotonic reading inside one process, from the start of the admission to its end). `ready_miss` and `failed` run from the creation of the job's queue row (`now()` of the admission transaction) to the terminal update, both on the database clock; they do not include the time before the queue row exists (request parsing, plan resolution, quota) nor the time after the terminal update until a client sees it (polling). The user-perceived latency is measured from the request start until the terminal state is observed by an external load generator; this metric is a server-side baseline, not that number.
- **Worker duration with a bad clock:** `job_completed` and `job_failed` carry an additive `durationKnown` field. It is false when a clock read threw or was not finite, or when time went backwards; `durationMs` is unchanged (the old clamped value, so the log contract is the same) and the aggregator skips such a duration (the job is still counted in `jobs_total`). An event without the field (an older emitter) is observed as before. Other events (phases, sandbox allocation, lease) still use the clamped value; this correction is deliberately limited to job duration.
- **Metrics OFF:** no observer is attached to the control plane, so no store update carries one (the PostgreSQL statement is the plain `RETURNING *`), the admission does not read a clock, and nothing is observed.

## Resource Scheduling metrics (proposed)

The Resource Scheduling draft adds 20 fixed series: one local waiting-ticket gauge, eight fixed outcome counters (`granted`, `timeout`, `aborted`, `closed`, `disk`, `memory`, `both`, `unknown`), and an eight-bound wait histogram (eight buckets plus infinity, sum and count = 11). The code catalogue becomes 585 series, below the unchanged cap of 600. Outcomes `disk`, `memory`, `both` and `unknown` count probe decisions, not distinct jobs; the others count ticket completions. A single waiting ticket can contribute several probe decisions. Wait begins when the gate ticket is enqueued and ends at grant or removal; it excludes queue wait and execution. Gauges and counters are observations, never inputs to scheduling. Instrumentation is in-process, uses only fixed labels, has no I/O and errors are dropped; it does not change resource ownership or job outcome. These are proposed code-level metrics, not real-host validation.
