# Readiness design (decided 2026-12-31; implementation in a separate Draft PR)

Scope: `/readyz` of the production preview API. No metrics endpoint and no exporter.

## What exists and who uses it (read from `main` at `82dec53`)
- `GET /healthz` always answers `200 {"ok": true}`: liveness only. Unchanged by this design.
- `GET /readyz` answers `200 {"ready": true}` or `503 {"ready": false}` from one boolean (`isReady`). In production that boolean is a database ping of the static and the full-stack control planes.
- Startup already refuses to listen until preflight (`services/production/preflight.ts`) and the startup reaper gate have passed; nothing re-checks them afterwards.
- Consumers found in the repository: `scripts/production-smoke/api.ts` (operator-run; requires HTTP 200 and `body.ready === true` on the **public** endpoint, extra fields would be tolerated) and the operator restart procedure in `docs/CHROME_WEB_STORE.md` ("verify `/healthz` and `/readyz`"). Earlier release records show the public endpoints answering through Caddy.
- Not found: any health-check, upstream-removal or load-balancer configuration. The Caddyfile is not tracked in this repository. **No behaviour of the live reverse proxy is assumed**; whether it removes an upstream on a `503` is unknown and must be confirmed from the deployed configuration before anyone relies on it.

## Decisions (owner, 2026-12-31)
1. Disk pressure makes the process not ready only when a new job could not be admitted safely. Reading the status of existing jobs and serving finished artifacts are served by other routes and are not touched by readiness inside the process. Because the proxy's reaction is unknown, the recommendation to operators is: do not use `/readyz` to take the API out of rotation for read traffic until the deployed configuration is reviewed.
2. Worker checks are separate (`static`, `backend`, `fullstack`) and exist only for the loops that production actually constructed.
3. A worker that is busy with a legitimately long job must never be declared failed because of a heartbeat gap.

## Public response contract (deliberately minimal)
`/readyz` is public. It keeps exactly `{"ready": boolean}` with status `200`/`503`; nothing else is added. Per-check names and values (capacity pressure, which worker family is stuck) would tell an outside party when the service is weakest, and the live proxy's treatment of the body is unknown. The reason for a transition is logged instead: one line per state change with the failing check names only (fixed names such as `database`, `disk`, `workers.static`), never exception text, paths, sizes, hosts or ids. A detailed, access-controlled view belongs with the future metrics endpoint.

## Checks
| Name | Not ready when | Notes |
| --- | --- | --- |
| `database` | a ping fails or does not finish within the check timeout | both control planes |
| `disk` | the sandbox disk allocator would refuse the next job: free bytes below hard limit + host reserve + bytes already reserved by live bundles | the allocator's own admission rule (`hasAdmissionHeadroom`), not a copy of it; artifact storage is not included (a full artifact disk fails that job with `PUBLISH_FAILED`) |
| `workers.static` / `workers.backend` / `workers.fullstack` | a loop of that family is unhealthy (below) | only families with at least one constructed loop |
| `maintenance` | no maintenance tick has finished for `max(5 x interval, 10 min)` | a hung or dead maintenance loop; a tick that finishes with an error still counts as alive and is already logged |
Shutdown is not a check: `shutdown()` flips the probe to not ready **first**, before aborting any worker, and the cached healthy result is discarded at that moment.

### Worker loop states and the heartbeat rule
Each loop reports through an optional activity observer (a failing observer can never affect the loop):
- `idle`: polling the queue. Healthy while the last poll is younger than `3 x pollInterval + 5 s`.
- `busy`: holding a lease. The heartbeat is the lease renewal, which the loop already performs every `leaseMs / 3`. Healthy while the last renewal (or lease start) is younger than `leaseMs`, i.e. three missed renewals. A job may therefore run for as long as its own timeout allows without any heartbeat of its own; a blocked event loop stops the renewals and is detected after one lease period, which is also when the queue would hand the job to someone else.
- `draining`: shutdown requested, finishing the current lease. Healthy.
- `stopped`: the loop returned. Healthy only if it was draining first; an unexpected stop is a failure.
The backend runtime worker is "busy" for as long as the runtime process lives; the same rule applies.

## Probe mechanics
- One `ReadinessProbe` evaluates all checks at most every 2 s and shares an in-flight evaluation between concurrent requests.
- Each check has a 1 s timeout. A timed-out check counts as not ready. **At most one run per check is ever outstanding**: while an earlier run is still pending, later evaluations report that check as not ready without starting another, so repeated requests cannot pile up unfinished work. A check that throws is a failure; nothing throws into the HTTP handler.
- The log line is written only on a change of the failing set.

## Tests planned (and implemented in the implementation PR)
Probe: all ok is ready, any failure or timeout is not ready, a hung check starts exactly one run no matter how many requests, recovery after it settles, shutdown overrides a cached healthy result immediately, a throwing check, hostile error text never appears in a response or log. Worker activity: idle/busy/draining/stopped transitions, a long busy job stays healthy while renewals arrive and fails when they stop, unexpected stop, observer failures do not change loop behaviour for all three loops. Disk: headroom true/false/error from the allocator rule. Contract: `{ready}` only, `/healthz` unchanged, production smoke accepts it. PostgreSQL integration (existing job): the database check against a real pool, including a closed pool.

## Not covered
Runsc or container probes (preflight and job failures cover them), queue depth and wait (metrics), GitHub reachability, certificate and DNS state of the artifact origin, and any statement about how the live proxy uses the endpoint.
