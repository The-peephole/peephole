# Readiness endpoint design (design only; nothing here is implemented)

Status: proposal for owner review. Scope: `/readyz` of the production preview API. No exporter, no metrics endpoint.

## Today (read from `main` at `80bbe45`)
- `GET /healthz` always answers `200 {"ok": true}`: liveness only.
- `GET /readyz` answers `200 {"ready": true}` or `503 {"ready": false}` from one boolean. In production that boolean is `database.ping()` of the static and the full-stack control planes (`services/production/server.ts`). The backend-runtime queue shares the same database.
- Startup already refuses to listen until preflight (`services/production/preflight.ts`: runsc, cgroup v2, iptables, loop and mount tools, rootfs, disk layout) and the startup reaper gate (`reapAll`) have passed, so a process that answers at all has passed them once. Nothing re-checks them afterwards.
- The API listens on loopback; whatever consumes `/readyz` (a reverse proxy, a supervisor, an operator) is outside the repository. Its identity and polling interval are open questions below.

## What readiness should mean
"This process can accept a new preview job and run it to completion now." It is deliberately narrower than "everything is fine": degradation that does not stop new jobs belongs in metrics, not here.

## Proposed checks (all cheap, bounded, cached)
| Check | Source | Not ready when |
| --- | --- | --- |
| `database` | existing `ping()` (both control planes) | ping fails or exceeds 1 s |
| `shutdown` | flag set at the start of `shutdown()` | draining: stop receiving new work before the workers are aborted |
| `workers` | each `PreviewWorkerLoop` / backend / full-stack loop records `lastPollAt` (one field, monotonic clock) | no loop polled within `3 x pollInterval + leaseMs/3` (a stuck or crashed loop) |
| `disk` | `statfs` of the bundles root and of the artifact storage directory, same reserve the allocator already enforces (`minimumHostReserveBytes`) | free bytes below the reserve (the allocator would refuse the next job anyway) |
| `maintenance` | timestamp of the last successful maintenance tick | no success for `5 x maintenanceIntervalMs` (reapers failing: resource leak risk) |

Deliberately not checked: runsc `--version` or a container start (too heavy and already gated by preflight; a broken runsc surfaces as `RUNNER_UNAVAILABLE` job failures and in metrics), queue depth or wait time (load, not readiness), GitHub reachability (jobs fail with their own error code), certificates/DNS of the artifact origin.

## Response contract
- Status code: `200` iff every check is `ok`, else `503`. Body: `{"ready": boolean, "checks": {"database": "ok"|"fail", "shutdown": ..., "workers": ..., "disk": ..., "maintenance": ...}}`.
- Fixed check names and the three values `ok`, `fail`, `unknown` (a check that timed out). Never exception text, paths, byte counts, hostnames or ids: the safe-diagnostics rule in `AGENTS.md`. Detail goes to the structured log as a single line with the check name and a fixed reason code, rate-limited to state changes.
- `/healthz` stays as is.

## Mechanics
- A small `ReadinessProbe` registry in `services/production/` (name, async check, timeout) evaluated at most every 2 s; concurrent requests share the in-flight evaluation, so a load balancer cannot amplify work. Each check has its own 1 s timeout; a throwing check is `fail` and never throws into the HTTP handler.
- No new dependency, no new endpoint, no change to `isReady` consumers: `isReady` becomes the registry result; the `{ready}` field stays for compatibility and `checks` is additive.
- Loops expose `lastPollAt` through a read-only accessor; instrumentation must not change leasing, as with the P3 log (tested the same way).

## Tests planned
Unit: each check ok/fail/timeout, all-ok is 200, any fail is 503, a throwing check, response contains only the fixed names and values (hostile error text never appears), concurrent requests share one evaluation, cache expiry. Loop heartbeat: advances while polling, stalls when the loop is blocked, unaffected by a failing probe. Integration (existing PostgreSQL job): database check against a real pool, including a closed pool.

## Open questions for the owner
1. Who consumes `/readyz` (reverse proxy health check, supervisor, human)? It decides the polling rate and whether `shutdown` should flip readiness before the listener closes (recommended).
2. Is it acceptable that disk pressure makes the process not ready (a proxy would then stop sending traffic, but running jobs continue)? Alternative: report it as `degraded` without failing readiness.
3. Should the three worker families be one `workers` check or separate (`workers.static`, `workers.backend`, `workers.fullstack`)? One check is proposed to keep the surface small.
