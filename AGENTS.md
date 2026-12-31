# AGENTS.md — rules for working on Peephole

Short working rules. Details and history stay in `CODEX.md` (full engineering guide, kept as is),
`docs/DECISIONS.md`, `docs/ARCHITECTURE.md`, `docs/TEST_PLAN.md`. Current status: `STATE.md`.
When in doubt, read the code and its tests first; docs and memory can be stale.

## Workflow

- Never work on `main`. One branch and one PR per scope; no unrelated cleanup in a PR.
- Open PRs as Draft. Do not merge, tag or release unless the owner explicitly orders it.
- Commits end with the co-author line the session prescribes. PR bodies end with the Claude Code line.
- Push with the noreply identity (`<id>+<login>@users.noreply.github.com`), never a personal email.
- Scan the diff for secrets before every push. Never print or log a secret, token or env value.
- Keep historical release/decision records intact; append a note instead of rewriting.
- Do not call a capability done from a plan, fixture, type or test name. Check the production
  composition (`services/production/server.ts`) and the environment-gated evidence.

## Checks (same as CI, `.github/workflows/ci.yml`)

Run from a clean checkout of the branch (`npm ci` first):

1. `npm run format:check` (fix with `npx prettier --write <files>`)
2. `npm run lint`
3. `npm run typecheck` (`tsc` is strict with `noUncheckedIndexedAccess`; vitest does NOT typecheck)
4. `npm test` (portable unit tests; real/Postgres suites are skipped without their env)
5. `npm run build` (extension build)
   Also in CI: `npm run test:postgres` (needs `PEEPHOLE_POSTGRES_TEST_URL`). Report what you did not run.

## Environment-gated tests (need approval before running)

- Real gVisor/runsc suites (`tests/real*.test.ts`, `m12*`, `PEEPHOLE_REAL_GVISOR_TESTS`) need Linux,
  root-ish host setup and change host state (mounts, `ip_forward`, runsc state). WSL2 only, never
  concurrently with another heavy run, never on a machine serving production.
- Real network suites (`PEEPHOLE_REAL_NETWORK_TESTS`) hit live GitHub/npm.
- WSL `.wslconfig`, system packages, `/srv`, `/run/peephole`: do not change without approval.
- No AWS or any paid resource, no production deploy, no Chrome Web Store update.

## Safe scripts on WSL and Windows mounts

Written after a failed `git clone` let a script run a Linux `npm ci` inside the Windows checkout (2026-12-31;
only ignored files were damaged and repaired). For any script that writes (`npm ci`, build, tests, setup):

- `set -eu` (plus `pipefail` where pipes matter); the first failed step stops the script. Never continue after a failed clone or `cd`.
- Use an absolute work directory on the Linux filesystem. Before the first writing command check: it exists and `cd` succeeded,
  the physical path is not under `/mnt/*`, it is the git top level, `HEAD` equals the expected full SHA, the tree is clean. Re-check after the run.
- Never run a Linux package manager or build with a Windows-mounted working directory. Clone into WSL from a `git bundle`
  (cloning from `/mnt/c` fails on safe.directory ownership); do not widen `safe.directory` globally.
- Real-environment suites: one at a time, host snapshot before and after, stop on any foreign process, marker path or residue;
  do not retry or force-delete after a failure. Remove only resources the run created, by exact path.

## Architecture to preserve

- Extension content scripts never get an arbitrary-fetch primitive; background does fixed, validated calls.
- Client proposes a plan; the server independently re-derives it at the exact commit SHA. Branch names
  are never job or cache identity.
- `services/preview-worker/worker.ts` depends on ports; `gvisor/` is the only production isolation.
  `local/` is unsandboxed and trusted-source only.
- Static build, `backend-v1` and `fullstack-v1` are separate contracts and pipelines. Their existence is
  not "arbitrary backends/secrets/databases are supported" (see CODEX.md baseline).
- Support is capability-driven (adapter registry); no repository-specific conditionals.

## Security invariants (never weaken)

- Repository files, dependency scripts, build tools and output are hostile.
- Exact commit identity; non-root gVisor, read-only rootfs; bounded CPU, memory, PIDs, wall time,
  archive/workspace/output size; no host socket, no sibling-job access.
- Install: public egress only, private/loopback/link-local/metadata/host/inter-job blocked.
  Build: no network. Backend runtime: ingress-only.
- No repository or infrastructure secrets in the sandbox, client state or logs. Generated and
  database secrets are delivered only through their tmpfs files, never `process.env`/OCI config.
- Artifacts are served from an isolated origin with restrictive headers and expiry.
- Logs, metrics and diagnostics use fixed enumerations and allowlisted fields only: never exception
  text, process output, job/repository/worker ids as metric labels, env values or archive content.
- Security claims need real-host evidence, not unit tests or configuration alone.

## Resource reclamation (every new resource needs an owner and a reaper)

- Anything the worker creates (rootfs bundle, workspace disk, network namespace/veth/subnet, runsc
  container, secret/env/database credential files, temporary database and role, artifact dir) needs a
  durable ownership record and cleanup on the normal path, the failure/cancel/timeout path and startup
  reconciliation. Cleanup failures must be observable, not swallowed, and must fail closed.
- Retire a bundle atomically (rename to `.peephole-destroying-*`) before removing it; scans and
  destroys race otherwise (P2C). The periodic reaper retries a failed removal every tick (`reapRetiredAllocations`); a startup pass does the rest.
- Serialize network reaper inspection with normal teardown. Do not weaken the guards to make a test pass.
- Instrumentation (logs/metrics) must never change job outcome, queue state, lease ownership or release.
- Lessons from the PR #86 review (missed by CI): a stream you write to directly needs an `'error'` listener
  (an unhandled EPIPE is an uncaught exception; `console.*` hides this, `process.stdout.write` does not) and
  must drop, never wait, under back-pressure. A log sink writes a projection of allowlisted fields, not the
  object it was handed. Time across machines is measured on one clock (the database's), never a worker's.
  Comments and PR text that promise "cannot delay/throw/leak" must be backed by a test that tries to break them.

## Style

- TypeScript strict, no `any` in product code, ports/adapters, small pure modules. Match neighbouring files.
- Fixed enumerations over free text; validate at every message boundary.
- Tests live next to the layer they protect in `tests/`; fakes in `tests/support/`.
- Windows host: use PowerShell or Git Bash; real tests and shell scripts run in WSL Ubuntu-24.04.
