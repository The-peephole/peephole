# Metrics M4: real-host integration verification plan (not run; needs the owner's approval)

Status: **executed once on `4c04f0d7543de90e620cb626b2e929a2a07e342b` (2026-12-31); results in `C:\dev\evidence\peephole\P5-METRICS-M4-REAL\RESULTS.md`** (an earlier attempt on `be64583` was ended by a harness defect and is kept). The plan text below is the design that was run; section 6 is its final form. The portable and PostgreSQL-CI evidence for M4 is in `tests/collector.test.ts`,
`tests/sharedStateCollector.test.ts`, `tests/processAndReadinessCollectors.test.ts`, `tests/metricsCollectorsRuntime.test.ts` and
`tests/postgresMetricsCollector.test.ts` (run by `npm run test:postgres`); it is not a substitute for the items below.

## 0. Stack and the exact SHA

S4 (`feat/metrics-s4-readiness-snapshot`, #101) is the base of M4 (`feat/metrics-m4-collectors`). The run is done on the **M4 head SHA** (which contains S4), after CI is green on
that SHA, from a root-owned isolated clone created from a `git bundle` as in `P5-METRICS-M2-REAL` (plain git, guard script, Linux Node 24.20.0, no `safe.directory`).
Neither PR is merged before the run; if the run finds a defect, it is fixed in the PR and the run is repeated on the new SHA (one run per SHA, no retry of a failed run).

## 1. Approval scope requested (same shape as the M2 run, nothing wider)

WSL start and read-only preflight; the isolated root clone; the dedicated test parent and a new rootfs; the existing `pgtest` cluster; a dedicated empty database and a
login-only role (dropped afterwards); the verified `runsc`; temporary `net.ipv4.ip_forward=1` restored to 0; the approved minimal netfilter initialisation if the tables
are empty after a boot; loopback-only metrics port. **Additionally, for step 6 only and separately switchable:** stopping and starting the `pgtest` cluster once while the
test server runs. Not requested: AWS, packages, `.wslconfig`, host IP changes, production hosts, deployment, the Chrome Web Store.

## 2. Harness support to add before the run (test code only, in the M4 PR; the R0-R3 contract and guards are not relaxed)

The existing opt-in `PEEPHOLE_B2_METRICS_MODE=off|on` observations stay. M4 needs more observations, written the same way (fixed codes, numeric details, no bodies):
the exposition check must accept the M4 catalogue (39 families, 362 to 423 samples); parsing of the shared, process, worker-loop, readiness and freshness series; a
`/proc/<server pid>/status` read for RSS; seeding of a few rows into the **dedicated test database** through its login role (never another database); a stored **body hash and
status** for every API-port request (the M2 run did not keep the response body).

## 3. Steps (OFF then ON, one run each, host snapshot before and after, no retry, no force-delete)

1. **Readiness OFF/ON comparison.** R0-R3 with the metrics off and on exactly as in the M2 run; every scenario verdict and the evidence codes must be identical. R2 additionally
   checks that `/readyz` stays exactly `503 {"ready":false}` while the collectors run. Any difference is a FAIL of the PR, not a flake.
2. **API-port 401/404 (owed from M2).** Unauthenticated `GET /metrics` and unauthenticated `GET /v1/not-a-registered-route` on the real API port: same status (401), content type and
   body hash; no exposition. Repeat with a valid session if the harness can mint one with the test signing secret. The observation judges content, never "not 200" alone
   (`classifyApiPortNoExposition`).
3. **Collector against the real PostgreSQL.** With the empty database: after the first interval every shared gauge is a real 0 and `collector_last_run_ok{shared_db} = 1`,
   `collector_runs_total{shared_db,ok} >= 1`. Then seed queued, delayed, leased, expired-lease, duplicate-cache-key and expired-cache rows in the test database and check each
   number after the next interval (the portable PostgreSQL test proves the SQL; this proves it through the real server, pool and role). The backend queue series must be absent.
4. **Process resources.** Scraped `process_resident_memory_bytes` within a stated tolerance of `VmRSS` read from `/proc/<pid>/status` at the same moment (RSS is sampled
   at slightly different instants, so the tolerance is part of the check, not hidden); `uptime_seconds` consistent with the child's start; event-loop quantiles present, finite
   and ordered (p50 <= p99 <= max); `worker_loops` equals the configured loops (static concurrency, 1 backend, 1 full-stack), all `idle` once ready.
5. **Readiness mirror.** `readiness_check_ok` equals the verdict of each check as `/readyz` just judged it (the mirror shows a check only after `/readyz` was polled; with
   nobody polling it becomes unknown after 60 s). Not ready in R2: the `disk` check is 0 and the others 1.
6. **Collection delay and failure (separately approved).** Stop `pgtest` once while the server runs: the shared collector must report errors/timeouts, keep the last values
   for up to 60 s then omit them (never zero), `collector_age_seconds` keeps growing, no duplicate collection runs pile up (count `pg_stat_activity` sessions of the
   role: at most one collector transaction at a time), the API and `/healthz` stay answered, `/readyz` goes 503 by the database check as it does without metrics.
   Start `pgtest` again: values return after the next interval. Record the exact timings.
7. **Shutdown and reclamation.** SIGTERM: the metrics port is released, no collector transaction remains (`idle in transaction` sessions of the role = 0), exit code 0,
   all R3 residue counters 0.
8. Failure injection stays as before (port held by the harness, `PEEPHOLE_METRICS=true`); servers are started one at a time and never share the dedicated database concurrently.

## 4. Evidence and recovery

New folder `C:\dev\evidence\peephole\P5-METRICS-M4-REAL\` (exact SHA, before/after host snapshots, OFF/ON verdicts, observation lines, listener and response evidence, logs,
`RESULTS.md`, `SHA256SUMS.txt`); earlier evidence folders are never overwritten. Afterwards: metrics port free, no server, runsc or vitest process, test parent and mounts
removed, database and role dropped, `pgtest` stopped (as at the start), `ip_forward` back to 0, old rootfs fingerprint unchanged, Windows repository unchanged. A failure
stops the run; nothing is retried or force-removed.

## 5. What this run still would not cover

Real preview-job load, collector cost under load, long-run memory, the host collectors (M5), the GitHub series, an external machine's view of the metrics port. Those stay for the
M6 integration phase.

## 6. Final form of the runbook (supersedes sections 2 and 3 where they differ)

- **No seeding into the running server's database.** A runnable queue row would be taken by the real workers. The real-server runs therefore use the **empty** dedicated database (real zeros, unknown versus zero, backend queue series absent, worker loops, process, mirror, freshness, outage). SQL correctness against seeded rows is shown by a **separate, independent step with no server and no worker connected**: `tests/postgresMetricsCollector.test.ts` run directly against the dedicated database inside a disposable schema that is dropped afterwards. Its evidence is kept apart (`logs/C1-collector-independent/`) and is never presented as a result of the production server.
- **Tolerances (defined before the run, in `tests/support/metricsM4Observation.ts`):** RSS within [low x 0.85 - 16 MiB, high x 1.15 + 16 MiB] of the `/proc/<pid>/status` VmRSS read just before and just after the scrape; uptime within [elapsed since spawn - 5 s, + 1 s]; wall-clock stamp + collector age = now within 5 s; event-loop quantiles ordered and finite (the values are Node's interval minus the 20 ms sampling resolution, approximate).
- **Collector sessions** are identified by `application_name = 'peephole_metrics'` (set with `SET LOCAL` for the length of the transaction), never by counting the login role's sessions. Sampling by the harness is periodic, so "at most one" is a sampled observation, not a proof; the proof of no accumulation is the combination with the abort-destroys-the-connection test and `idle in transaction` = 0 after shutdown.
- **Stopping `pgtest` (once, ON run only, `PEEPHOLE_B2_METRICS_DB_OUTAGE=1`):** the cluster must be exactly `18 pgtest` on `127.0.0.1:5434`; every client session on the cluster must be the dedicated database's own role (or the operator's `postgres` maintenance login), checked twice (before the server starts and just before the stop) from `pg_stat_activity`; any other session means nothing is stopped. `pg_ctlcluster 18 pgtest stop -m fast`, 100 s of sampling every 4 s, `pg_ctlcluster 18 pgtest start`, recovery sampling up to 2 minutes. The stale boundary (60 s) is reached by the 100 s window; with the fixed 15 s interval nothing shorter can show omission.
- **Known product behaviour to expect:** before this PR a database restart ended the server (an idle pool connection dropped by the server was an uncaught exception); the PR adds a pool `'error'` listener so the server stays up. The outage phase reports `SERVER_STAYED_UP_DURING_OUTAGE`.
