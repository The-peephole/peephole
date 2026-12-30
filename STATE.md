# STATE.md — where Peephole stands (update in the PR that changes it)

Last verified: 2026-12-30 against `main` = `94dc11b` (v0.3.1 line). Rules: `AGENTS.md`. Verify with
`git log` and the code before trusting this file.

## Shipped baseline

- Static preview, full-stack (`backend-v1`/`fullstack-v1`), generated secrets (M10), temporary Postgres
  (M11), user-provided non-sensitive config (M12-A/B, default-off). Details: `CODEX.md`, `docs/DECISIONS.md`.
- Performance work P1-P2D merged: baseline harness, rootfs `cp -a`, atomic bundle retire, worker cache recheck.
- Observability P3A-1a/1b/1c merged (#81, #82+#83): structured worker log module, wired into the worker,
  lease lifecycle events, clock/sink failure safe. P3B-1 (#84) and P3A-1d (#86: production sink, `queueWaitMs`) merged. Inventory: `docs/P3_OBSERVABILITY_INVENTORY.md`.

## In flight

- Draft PRs: readiness design (`docs/READINESS_DESIGN.md`) and its implementation. Do not merge without the owner's order.

## Remaining work, in suggested order

| #   | Item                   | Scope today                                                                                                                                                                                                                                                                                                                                                                     | Risk       |
| --- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| 1   | P3A-1d                 | Merged (#86). Follow-up: no metrics endpoint yet (snapshot only logged at shutdown).                                                                                                                                                                                                                                                                                            | done       |
| 2   | Cache lifecycle        | Merged (#87): bounded purge of expired cache rows. Capacity limits and job/quota row purging are not covered.                                                                                                                                                                                                                                                                   | done       |
| 3   | Reclamation gaps       | Merged (#89): retired (`.peephole-destroying-*`) bundles are retried every maintenance tick, removal outside the allocation lock. Real gVisor sandbox and golden-path suites passed with no residue. Still open: the runsc `null-netns` mount outlives all containers (one per state root, harmless, F-4); network and user-env reapers under injected failures on a real host. | low-medium |
| 4   | Readiness endpoint     | `/readyz` exists but only pings the database. Design decided in `docs/READINESS_DESIGN.md` (this PR); implementation in a separate Draft PR.                                                                                                                                                                                                                                    | low-medium |
| 5   | P2D Stage 2            | Shared in-flight build execution; designed only (`docs/P2D_*`). Large, security-relevant. Do not start before 1-3.                                                                                                                                                                                                                                                              | high       |
| 6   | Host/verification debt | Real temp-DB suite and M11/M12 combined harness not re-run since P2; follow-ups F-1..F-8 (see below).                                                                                                                                                                                                                                                                           | n/a        |

## Host and environment (checked 2026-12-31)

- Windows 11 host; WSL2 Ubuntu-24.04 (10 GB). Linux Node 24.20 is under `~/peephole-lab/toolchains` (PATH only), a
  SHA-512-verified runsc release-20261228.0 under `~/peephole-lab/p0c2a/extract` (used without installing), a disposable
  Postgres 18 cluster `pgtest` (127.0.0.1:5434, normally stopped). Nothing is installed system-wide.
- Verified on Linux at `80bbe45`: format, lint, typecheck, `npm test` (3454 passed), PostgreSQL integration suites
  (44 passed), real gVisor `realGvisorSandbox` (15/15) and `realGvisorGoldenPath` (1/1) with no residue.
- `scripts/gvisor/install-runsc.sh` is fixed (#88: pinned, checksum, safe extract, versioned install); a system-wide
  install has not been run and needs approval.
- Real runs use root, one sandbox at a time, `wsl-pro` stopped, a temporary `ip_forward`, and before/after host
  snapshots; the M12 and combined harnesses have not been re-run.

## Known follow-ups not fixed (from earlier evidence)

- F-2 memory/PID limit overrun stalls or kills the whole sandbox on this WSL2 kernel; verify on the
  production kernel. F-4 one `null-netns` mount per runsc state root persists (harmless, bounded).
- F-7 the old rootfs copy changed ownership of three directories; P2B switched to `cp -a`, re-verify the "trusted copy" claim.
- F-8 mount-based rootfs candidates add one host mount per job; needs a propagation and reaper design.

## Constraints in force

No AWS or paid resources, no production deploy or store update, no weakening of the security
boundaries, no concurrency default change, heavy or system-changing runs only with approval.
