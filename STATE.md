# STATE.md — where Peephole stands (update in the PR that changes it)

Last verified: 2027-01-02 (Singleflight section) against `main` = `71107f6`; the rest of this file was last verified 2027-01-01 at `8489bba` (Metrics M1-M6 merged; #110 and #111 are Draft docs/harness). Rules: `AGENTS.md`. Verify with
`git log` and the code before trusting this file.

## Shipped baseline

- Static preview, full-stack (`backend-v1`/`fullstack-v1`), generated secrets (M10), temporary Postgres
  (M11), user-provided non-sensitive config (M12-A/B, default-off). Details: `CODEX.md`, `docs/DECISIONS.md`.
- Performance work P1-P2D merged: baseline harness, rootfs `cp -a`, atomic bundle retire, worker cache recheck.
- Observability P3A-1a/1b/1c merged (#81, #82+#83): structured worker log module, wired into the worker,
  lease lifecycle events, clock/sink failure safe. P3B-1 (#84) and P3A-1d (#86: production sink, `queueWaitMs`) merged. Inventory: `docs/P3_OBSERVABILITY_INVENTORY.md`.
- Merged after #91: #92 (`install-runsc.sh`: no `| head -n 1` under `pipefail`, SIGPIPE defect reproduced and fixed), #93 (deterministic fake-timer tests for the `stop()` grace period; product code was correct), #94 (P4A/P4C results, M11 host requirements, script safety rules) and #95 (`tests/realServerReadiness.test.ts`: opt-in real production server `/healthz` and `/readyz` harness R0-R3 with portable verdict tests; merge commit `48319a3`, validated on the exact commit `4306169`).

## Singleflight (status 2027-01-02, main `71107f6`)

- Merged: queue-level Singleflight (lease arbitration `PEEPHOLE_QUEUE_SINGLEFLIGHT`, **default OFF**, #116), migration 006 with claim column, index and claim-clearing trigger (#115), lease-attempt fencing with atomic ready + cache publication and the lease-lost loop fix (#118), state-machine regression tests (#114), two-worker end-to-end test (#122), design (#113, `docs/SINGLEFLIGHT_DESIGN.md`), three gauges 562 -> 565 series (#123).
- Official real-host comparison at W=2 (evidence `C:devevidencepeepholeP5-SINGLEFLIGHT-AFTER-W2`, `RESULTS-AFTER.md`): ON 15/15 runs: same-key R=2 and R=6 build 2 -> 1 and sandbox allocation 2 -> 1 (all runs), different keys unchanged at 2/2; all jobs ready, cleanup failures 0, host clean after every run; followers used no slot and no extra attempt. OFF control (1 per scenario) on the same main behaves like the baseline. Latency: no per-request gain for R=2 (the follower waits for its leader), shorter wall time for R=6 only because one build is saved. Limits: harness-level jobs (no HTTP), n=5 ON vs 5 baseline on an older main, n=1 control.
- Open: harness PR #124 (Draft, tests only: ON/OFF switch, gauges in rows, `control-w2` mode); `lock_timeout` on the lease statement, failure sharing for deterministic failures, physical sandbox singleness (see the design), the default stays OFF until the owner decides.
- Resource Scheduling may start when: (1) the owner accepts these results and the default decision is made (or kept OFF); (2) #124 is merged or its switch is otherwise available for later comparisons; (3) a design states which resource is scheduled (sandbox slots, disk admission, network leases) and how it interacts with the lease-arbitration filter and the fence (lock order queue row -> job row -> artifact row must not change); (4) a baseline at W=4/R=12 is planned separately (not done here); (5) no product change before a measured bottleneck that Singleflight does not remove (the C scenario, different keys, is the remaining cost).

## In flight

- None. Readiness (#90 design, #91 implementation) is merged; see row 4.

## Remaining work, in suggested order

| #   | Item                                             | Scope today                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Risk       |
| --- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| 1   | P3A-1d                                           | Merged (#86). Follow-up: no metrics endpoint yet (snapshot only logged at shutdown).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | done       |
| 2   | Cache lifecycle                                  | Merged (#87): bounded purge of expired cache rows. Capacity limits and job/quota row purging are not covered.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | done       |
| 3   | Reclamation gaps                                 | Merged (#89): retired (`.peephole-destroying-*`) bundles are retried every maintenance tick, removal outside the allocation lock. Real gVisor sandbox and golden-path suites passed with no residue. P4A/P4C: no residue after any suite. Still open: the runsc `null-netns` mount outlives all containers (one per state root, harmless, F-4; not observed in P4C where state roots were test-owned); network and user-env reapers under injected failures on a real host.                                                                                                                                                                                                                             | low-medium |
| 4   | Readiness endpoint                               | Merged (#90 design, #91): `/readyz` is `{ready}` only and combines database, sandbox-disk admission headroom, per-family worker heartbeat (lease renewal), maintenance liveness and shutdown; reasons are logged as fixed check names. **Verified once on a real host (P4D, 2026-12-31, harness #95 at `4306169`): R0-R3 PASS** (details under Host and environment). Not covered: runsc probes, a metrics endpoint, live proxy behaviour on 503 (unconfirmed), the drain window with a held lease (R4), the busy-lease soak (R5), database outage, real disk exhaustion.                                                                                                                               | low-medium |
| 4a  | Metrics M2 (#99)                                 | Loopback-only opt-in listener `GET /metrics` (`PEEPHOLE_METRICS=1` + `PEEPHOLE_METRICS_PORT`, off by default) over the worker snapshot and build_info; 155 series. Portable tests and measurements only (`docs/METRICS_M2_MEASUREMENTS.md`); real-host run 2026-12-31 (`P5-METRICS-M2-REAL`): R0-R3 identical off/on, 23 of 24 observations PASS, the API-port check failed on a wrong expectation (401 vs 404, explained and pinned by `tests/apiPortMetricsExposure.test.ts`; response body not stored; repeat on the real host in the M4+ integration run; plan: `docs/METRICS_DESIGN.md` 11.5).                                                                                                     | low        |
| 4b  | Metrics M3 (Draft PR, not merged)                | HTTP route/status-class/duration/in-flight and static admission metrics (198 series, 353 in total), recorded only when metrics are on; portable tests and measurements only, no real-host run; see `docs/METRICS_DESIGN.md` 6.3.1 and `docs/METRICS_M3_MEASUREMENTS.md`.                                                                                                                                                                                                                                                                                                                                                                                                                                | low        |
| 4c  | Metrics S4 (#101) + M4 (#102), Draft, not merged | `ReadinessProbe.snapshot()` and background collectors (shared PostgreSQL state, process, worker loops, readiness mirror, freshness; 423 series). **Real-host run on `4c04f0d` (evidence `P5-METRICS-M4-REAL`):** R0-R3 identical OFF/ON, API-port `/metrics` identical to an unregistered path (401 / 404, body digests), empty-DB real zeros and no backend queue series, process RSS within the declared tolerance, DB stop/start once (server stayed up, values kept while fresh, omitted when stale, recovery); one sub-observation inconclusive (direct collector-session count). Collector SQL against seeded rows verified separately without a server. See `docs/METRICS_M4_REAL_HOST_PLAN.md`. | low        |
| 5   | P2D Stage 2                                      | Shared in-flight build execution; designed only (`docs/P2D_*`). Large, security-relevant. Do not start before 1-3.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | high       |
| 6   | Host/verification debt                           | Re-run done at `05d4447` (P4C): M11, M12 and the combined harness all PASS (see Host and environment). Real-host Readiness R0-R3 done at P4D (row 4). Open: F-2..F-8 below, failure-injected reapers, production kernel, R4/R5.                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | n/a        |

## Host and environment (checked 2026-12-31)

- Windows 11 host; WSL2 Ubuntu-24.04 (10 GB). Linux Node 24.20 is under `~/peephole-lab/toolchains` (PATH only), a
  SHA-512-verified runsc release-20261228.0 under `~/peephole-lab/p0c2a/extract` (used without installing), a disposable
  Postgres 18 cluster `pgtest` (127.0.0.1:5434, normally stopped). Nothing is installed system-wide.
- Real-host results. Evidence is kept outside the repository, on the Windows host under `C:\dev\evidence\peephole\` (from WSL:
  `/mnt/c/dev/evidence/peephole/`): `P4A-REGRESSION`, `P4B-INSTALLRUNSC`, `P4C-REGRESSION`, `P4D-READINESS-DESIGN`, `P4D-READINESS`; earlier phases `P0-*` to `P3C`:
  - P4A at `61296d6`: `test:postgres` 45/45, real gVisor `realGvisorSandbox` 15/15 and `realGvisorGoldenPath` 1/1, no residue.
  - P4A rerun at `05d4447` (Linux, guard applied): `npm ci` + `npm test` 3535 passed, 0 failed.
  - P4C at `05d4447` (dedicated parent, new rootfs, dedicated PostgreSQL 18, one suite at a time):
    M11 `realTemporaryDatabaseRuntime` 7/7 (8.2 s), M12 `realUserEnvironmentRuntime` 13/13 (E1-E5, G1-G6, H2/H3; 36.5 s),
    combined `realCombinedEnvironmentRuntime` 1/1 (11.2 s) with all 10 stages PASS (preflight, setup, fullstack, readiness,
    materials, config, query, secret, stop, reclamation), `resourcesPreserved:false`. Test-owned resources left after every suite: 0.
    The combined `query` stage is a harness PASS of the pinned backend's `/api/db-check`; no separate SQL/HTTP exchange is stored.
  - Earlier combined passes (before P2, `98cab83` + #74): P0-C2F `f4`/`f5`, #74 body (2 runs).
  - P4D (real production `server.ts` under the opt-in harness `tests/realServerReadiness.test.ts`, merged as #95; validated on its
    final commit `4306169ba8cd827fbdaa9dcc6f3cb87535035729`, evidence `P4D-READINESS\attempt3-netfilter-init`). Three attempts, the
    first two blocked by the environment before any scenario ran (no verdict, no evidence line):
    1. attempt 1 (`P4D-READINESS`, files directly in that folder): the harness runs as root and ran `git rev-parse HEAD` in a clone
       owned by an unprivileged user, so git refused ("dubious ownership"); two ways around it were not used.
    2. attempt 2 (`P4D-READINESS\attempt2-root-clone`): with a root-owned clone the existing resource audit stopped the preflight with
       `RESOURCE_AUDIT_RULES_EMPTY`: it needs `COMMIT` in `iptables-save` and `ip6tables-save`, and a freshly booted WSL (nf_tables
       backend) has no table yet.
    3. attempt 3: after the owner-approved minimal netfilter initialisation (one uniquely named temporary user chain per family,
       created and deleted by name; 0 rules, default policies ACCEPT, backend and modules unchanged, the audit itself unmodified) the
       harness ran once and all scenarios passed: R0 PASS (`/healthz` exactly `200 {"ok":true}`), R1 PASS (30 samples of exactly
       `200 {"ready":true}`, one `ready` log line, no flapping; 3 warm-up attempts), R3 PASS (the shutting-down readiness line
       precedes `received SIGTERM`, no request started after it was answered ready, clean exit, residue 0; **HTTP 503 during the drain
       NOT_OBSERVED**), R2 PASS (OBSERVATION, CLEANUP and FINAL: 10 samples of exactly `503 {"ready":false}` with only `disk` in the log;
       exit code 0; residue 0). **No real disk was filled**: only the child process's `PEEPHOLE_HOST_DISK_RESERVE_BYTES` was changed.
       Limits: one real-host run; the evidence is harness verdicts with fixed codes and counters, **the raw HTTP exchanges and the
       server's log lines are not stored**.
  - Test-owned resources left by P4D: 0 (parent, rootfs, database and role, credential file, pgtest, keepalive all recovered).
    **Structural change left on purpose**: empty IPv4 and IPv6 `filter` tables (INPUT/FORWARD/OUTPUT ACCEPT, no rule); they are not a
    test-owned resource, are removed only by a WSL restart, and nothing was flushed or unloaded.
- Test-owned resources remaining after the real runs: **0** (no runsc process, loop device, veth/netns, iptables rule, test mount,
  tenant database or role, run directory or credential file; checked after every suite, before any manual action).
- Host state that is **not** a test-owned resource and not a failure (kernel or runtime structure, gone after a WSL restart or
  harmless): an empty `/run/netns` tmpfs mount, empty iptables tables (kernel module state, 0 rules), the kernel's `dummy0` link that
  appears when a dummy interface is added, and the runsc `null-netns` mount per default state root (F-4; not observed in P4C where
  the state roots were test-owned).
- One expected test side effect, removed by hand under a rule: the M11 suite creates an empty `/run/peephole` (a production-marker
  path) that must be proven empty (no files, no mounts) and removed by exact path before the M12 suites, which refuse it.
- Real runs use root, one suite at a time, a temporary `ip_forward`, and before/after host snapshots; `wsl-pro` was stopped in
  the P4A static runs. `scripts/gvisor/install-runsc.sh` is fixed (#88, #92); a system-wide install has not been run and needs approval.

## Known intermittent CI/test failures (not fixed unless noted)

- `installRunscScript`: fixed in #92 (SIGPIPE under `pipefail`). The earlier CI/WSL failures had no captured stderr, so their link to
  this cause is by consistency, not proof.
- `backendRuntimeProcess` stop grace test: fixed in #93 (test measured a real 20 ms timer against `Date.now()`).
- `subnetAllocator` "never hands out an already-leased slot concurrently" (CI 2026-12-29: "lock must contain exactly one owner marker"): not investigated.
- `m12TestHostLifecycle` "ancestry of process ... could not be inspected; refusing to continue" (2 CI occurrences on 2026-12-31: #91 in
  "rejects bad attestation", and the `main` run of `1e1f4d7` in "Finding 1"): not investigated, each passed or was environmental on rerun.
- Harness improvement candidates (recorded only, nothing changed): evidence/INCONCLUSIVE line when the readiness harness preflight fails
  (git or `RESOURCE_AUDIT_*`); record in R1 what the warm-up attempts returned and in R3 the HTTP outcome of requests after the shutdown line.
- Latent: `curl ... | awk '{print $1; exit}'` (remote checksum) in `install-runsc.sh` has the same pipe shape as the #92 defect; network path only, untested.
- Leftover: after a prompt `stop()` the `sleep(stopGraceMs)` timer stays armed until it fires (harmless).

## Known follow-ups not fixed (from earlier evidence)

- F-2 memory/PID limit overrun stalls or kills the whole sandbox on this WSL2 kernel; verify on the
  production kernel. F-4 one `null-netns` mount per runsc state root persists (harmless, bounded).
- F-7 the old rootfs copy changed ownership of three directories; P2B switched to `cp -a`, re-verify the "trusted copy" claim.
- F-8 mount-based rootfs candidates add one host mount per job; needs a propagation and reaper design.

## Constraints in force

No AWS or paid resources, no production deploy or store update, no weakening of the security
boundaries, no concurrency default change, heavy or system-changing runs only with approval.

## Update 2027-01-01 (Metrics and baseline)

- Metrics M1-M6 are merged (562 series, cap 600, `docs/METRICS_DESIGN.md`); the allocator self-wait fix (#106) and S6 (#108) are merged. Real-host evidence: `P5-METRICS-M5M6-REAL`, `-DIAG`, `-D3D4` (outside the repository).
- P2D Stage 2 (shared in-flight build execution) is the Singleflight work: designed in `docs/SINGLEFLIGHT_DESIGN.md` once merged; not implemented. Baseline and pilot scope: `docs/SINGLEFLIGHT_BASELINE_PLAN.md`.
- Open: an intermittent leftover sandbox bundle seen once in a W=1 pilot (unexplained, not reproduced in D1/D3); the `null-netns` mount per runsc state root (F-4).

## Resource Scheduling design (2027-01-02)

- Design only: `docs/RESOURCE_SCHEDULING_DESIGN.md`, based on `84cd49a`; #124 and #125 are merged. Proposed default-off process-local static-worker admission gate, with existing allocator and fencing authoritative. No product implementation, benchmark or default change in this work.
- Local admission holds a worker slot and its first lease attempt; it cannot coordinate backend workers or other processes. Memory thresholds, bounded wait and real-host approval remain open. W=4/R=12 is not authorized by this design.

## Resource Scheduling implementation baseline (2027-01-02)

- #127 and #128 are merged at `27e8f46` and `6aae8b7`: process-local gate and static-worker injection seams, with allocation-time deadline and closed-gate checks. Production does not wire admission at this baseline. Singleflight remains default OFF.
- The memory probe/configuration, metrics and controlled verification harness are proposed separately in #129–#131. They are not real-host performance or isolation evidence. Any enablement, numeric policy and real-host run require separate review and approval.

## Resource Scheduling follow-up (2027-01-03)

- #132 separated the admission wait deadline from the total job deadline (squash `7d588c78ca8c86572af00b75f2c34772228da1e7`). #129 wired the opt-in memory probe and static-worker admission in production (squash `d5ceb6c69c80b37eddd097481b35b2150b2a7600`). Resource Scheduling and Singleflight remain OFF by default. Memory accounting is advisory, process-local and limited to visible cgroup ancestors; it is not a host-wide reservation.
- The staged host protocol is in `docs/RESOURCE_SCHEDULING_VERIFICATION.md`. Synthetic tests are not real-host evidence, and an executable host driver and separate approval are still required. Existing evidence and foreign host state must be preserved.

- #130 added bounded admission metrics (squash `6cc1d5e610230171333141ce3e473168d9e812d9`): 585 total series against the 600-series cap. Refusals are sampled probe outcomes, not counts of unique jobs.
