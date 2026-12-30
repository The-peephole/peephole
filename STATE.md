# STATE.md — where Peephole stands (update in the PR that changes it)

Last verified: 2026-12-30 against `main` = `94dc11b` (v0.3.1 line). Rules: `AGENTS.md`. Verify with
`git log` and the code before trusting this file.

## Shipped baseline

- Static preview, full-stack (`backend-v1`/`fullstack-v1`), generated secrets (M10), temporary Postgres
  (M11), user-provided non-sensitive config (M12-A/B, default-off). Details: `CODEX.md`, `docs/DECISIONS.md`.
- Performance work P1-P2D merged: baseline harness, rootfs `cp -a`, atomic bundle retire, worker cache recheck.
- Observability P3A-1a/1b/1c merged (#81, #82+#83): structured worker log module, wired into the worker,
  lease lifecycle events, clock/sink failure safe. P3B-1 merged (#84): `workerMetrics.ts` aggregator. #85: this file. Inventory: `docs/P3_OBSERVABILITY_INVENTORY.md`.

## In flight

- Draft PR P3A-1d: production sink + `WorkerMetrics` wiring and `queueWaitMs` from the Postgres queue
  (database clock; first attempt since enqueue, retry since it became available, recovery since lease expiry).
  Needs owner review; do not merge without the owner's order.

## Remaining work, in suggested order

| #   | Item                                    | Scope today                                                                                                                                                                                                                                                                                                                                                             | Risk       |
| --- | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| 1   | P3A-1d: production sink + `queueWaitMs` | Implemented in the Draft PR (see In flight). Follow-up: no metrics/readiness endpoint yet (snapshot is only logged at shutdown).                                                                                                                                                                                                                                        | in review  |
| 2   | Cache lifecycle                         | Reads ignore expired `peephole_preview_artifact_cache` rows, but nothing deletes them (the only `DELETE`s are queue rows and production artifacts). Expired production artifacts are already reaped (`listExpired`/`deleteIfStillExpired`). Add a bounded purge of expired cache rows; check a cache hit whose artifact was reaped. No size cap exists. (about 3 files) | low        |
| 3   | Reclamation gaps                        | Periodic reaper does not retry a failed `.peephole-destroying-*` removal; its unlocked listing can fail closed once. Needs real-gVisor evidence.                                                                                                                                                                                                                        | medium     |
| 4   | Readiness endpoint                      | `/healthz` is liveness only; add `/readyz` (database, runsc, disk). Design first.                                                                                                                                                                                                                                                                                       | low-medium |
| 5   | P2D Stage 2                             | Shared in-flight build execution; designed only (`docs/P2D_*`). Large, security-relevant. Do not start before 1-3.                                                                                                                                                                                                                                                      | high       |
| 6   | Host/verification debt                  | Real temp-DB suite and M11/M12 combined harness not re-run since P2; follow-ups F-1..F-8 (see below).                                                                                                                                                                                                                                                                   | n/a        |

## Host and environment (checked 2026-12-30, read-only)

- Windows 11 host; WSL2 Ubuntu-24.04 (10 GB). In WSL: no `node`, and `runsc` not found in `/usr/local/bin`
  or `PATH`. The WSL repo copy is at an older commit. Real gVisor and Postgres suites cannot run until
  Node and runsc are restored; that is a system change and needs the owner's approval.
- `scripts/gvisor/install-runsc.sh` was stale (404 paths, no helper directory, unpinned); the fix is in a Draft PR
  (pinned release, SHA-512 check, safe extraction, versioned install, no overwrite without `--force`).
- Windows CI parity: `npm ci`, format, lint, typecheck, `npm test`, `npm run build` all pass on a clean clone.

## Known follow-ups not fixed (from earlier evidence)

- F-2 memory/PID limit overrun stalls or kills the whole sandbox on this WSL2 kernel; verify on the
  production kernel. F-4 one `null-netns` mount per runsc state root persists (harmless, bounded).
- F-7 the old rootfs copy changed ownership of three directories; P2B switched to `cp -a`, re-verify the "trusted copy" claim.
- F-8 mount-based rootfs candidates add one host mount per job; needs a propagation and reaper design.

## Constraints in force

No AWS or paid resources, no production deploy or store update, no weakening of the security
boundaries, no concurrency default change, heavy or system-changing runs only with approval.
