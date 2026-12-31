# STATE.md — where Peephole stands (update in the PR that changes it)

Last verified: 2026-12-31 against `main` = `05d4447` (P4A/P4C real-host runs, see below). Rules: `AGENTS.md`. Verify with
`git log` and the code before trusting this file.

## Shipped baseline

- Static preview, full-stack (`backend-v1`/`fullstack-v1`), generated secrets (M10), temporary Postgres
  (M11), user-provided non-sensitive config (M12-A/B, default-off). Details: `CODEX.md`, `docs/DECISIONS.md`.
- Performance work P1-P2D merged: baseline harness, rootfs `cp -a`, atomic bundle retire, worker cache recheck.
- Observability P3A-1a/1b/1c merged (#81, #82+#83): structured worker log module, wired into the worker,
  lease lifecycle events, clock/sink failure safe. P3B-1 (#84) and P3A-1d (#86: production sink, `queueWaitMs`) merged. Inventory: `docs/P3_OBSERVABILITY_INVENTORY.md`.
- Merged after #91: #92 (`install-runsc.sh`: no `| head -n 1` under `pipefail`, SIGPIPE defect reproduced and fixed) and #93 (deterministic fake-timer tests for the `stop()` grace period; product code was correct).

## In flight

- None. Readiness (#90 design, #91 implementation) is merged; see row 4.

## Remaining work, in suggested order

| #   | Item                   | Scope today                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Risk       |
| --- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------- |
| 1   | P3A-1d                 | Merged (#86). Follow-up: no metrics endpoint yet (snapshot only logged at shutdown).                                                                                                                                                                                                                                                                                                                                                                                                 | done       |
| 2   | Cache lifecycle        | Merged (#87): bounded purge of expired cache rows. Capacity limits and job/quota row purging are not covered.                                                                                                                                                                                                                                                                                                                                                                        | done       |
| 3   | Reclamation gaps       | Merged (#89): retired (`.peephole-destroying-*`) bundles are retried every maintenance tick, removal outside the allocation lock. Real gVisor sandbox and golden-path suites passed with no residue. P4A/P4C: no residue after any suite. Still open: the runsc `null-netns` mount outlives all containers (one per state root, harmless, F-4; not observed in P4C where state roots were test-owned); network and user-env reapers under injected failures on a real host.          | low-medium |
| 4   | Readiness endpoint     | Merged (#90 design, #91): `/readyz` is `{ready}` only and combines database, sandbox-disk admission headroom, per-family worker heartbeat (lease renewal), maintenance liveness and shutdown; reasons are logged as fixed check names. Not covered: runsc probes, metrics endpoint, live proxy behaviour on 503 (unconfirmed). Not yet exercised against the real production `server.ts` on a real host (P4A/P4C did not touch `/readyz`); the design for that run is the next step. | low-medium |
| 5   | P2D Stage 2            | Shared in-flight build execution; designed only (`docs/P2D_*`). Large, security-relevant. Do not start before 1-3.                                                                                                                                                                                                                                                                                                                                                                   | high       |
| 6   | Host/verification debt | Re-run done at `05d4447` (P4C): M11, M12 and the combined harness all PASS (see Host and environment). Open: F-2..F-8 below, real-host Readiness, failure-injected reapers, production kernel.                                                                                                                                                                                                                                                                                       | n/a        |

## Host and environment (checked 2026-12-31)

- Windows 11 host; WSL2 Ubuntu-24.04 (10 GB). Linux Node 24.20 is under `~/peephole-lab/toolchains` (PATH only), a
  SHA-512-verified runsc release-20261228.0 under `~/peephole-lab/p0c2a/extract` (used without installing), a disposable
  Postgres 18 cluster `pgtest` (127.0.0.1:5434, normally stopped). Nothing is installed system-wide.
- Real-host results. Evidence is kept outside the repository, on the Windows host under `C:\dev\evidence\peephole\` (from WSL:
  `/mnt/c/dev/evidence/peephole/`): `P4A-REGRESSION`, `P4B-INSTALLRUNSC`, `P4C-REGRESSION`, `P4D-READINESS-DESIGN`; earlier phases `P0-*` to `P3C`:
  - P4A at `61296d6`: `test:postgres` 45/45, real gVisor `realGvisorSandbox` 15/15 and `realGvisorGoldenPath` 1/1, no residue.
  - P4A rerun at `05d4447` (Linux, guard applied): `npm ci` + `npm test` 3535 passed, 0 failed.
  - P4C at `05d4447` (dedicated parent, new rootfs, dedicated PostgreSQL 18, one suite at a time):
    M11 `realTemporaryDatabaseRuntime` 7/7 (8.2 s), M12 `realUserEnvironmentRuntime` 13/13 (E1-E5, G1-G6, H2/H3; 36.5 s),
    combined `realCombinedEnvironmentRuntime` 1/1 (11.2 s) with all 10 stages PASS (preflight, setup, fullstack, readiness,
    materials, config, query, secret, stop, reclamation), `resourcesPreserved:false`. Test-owned resources left after every suite: 0.
    The combined `query` stage is a harness PASS of the pinned backend's `/api/db-check`; no separate SQL/HTTP exchange is stored.
  - Earlier combined passes (before P2, `98cab83` + #74): P0-C2F `f4`/`f5`, #74 body (2 runs).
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
- `m12TestHostLifecycle` "rejects bad attestation" (CI #91, 2026-12-31: "ancestry of process ... could not be inspected"): not investigated.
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
