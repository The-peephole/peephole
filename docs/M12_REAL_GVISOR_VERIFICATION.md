# M12 Real Linux/gVisor Verification — Operator Runbook

**REAL_GVISOR_VERIFIED (2026-10-13, commit
`5ed0f925c4d8e3d9c7a549fda926b4983d087253`): Linux host checks 306 PASS;
E1–E5 5/5, G1–G5 6/6, H2/H3 1/1 — 12/12 PASS.**
The final execution (`reverify-20261013-3a2e1079/FINAL_REPORT.md`) also
verified the Guard's actual EC2 termination and zero newly created residual
AWS resources. That run was not production deployment. At that milestone,
H1 actual SIGKILL, actual PostgreSQL connectivity and Chrome E2E were
**NOT_VERIFIED**.
The later concurrent-exit/SIGTERM correction has portable regressions only;
the 12/12 result above does not attest to that newer code. Recheck G lifecycle
and H2/H3 on Linux before production activation. A green GitHub CI alone is
not real-host verification. Design: docs/USER_PROVIDED_ENVIRONMENT.md (D-035).

**2026-10-16 update:** a separately approved Production Chrome Fullstack
Canary at `aa26a11` passed frontend/backend/config delivery and ordinary Stop/
physical cleanup, followed by Stable rollback with M12 OFF. This closes that
limited Chrome E2E gap, not H1, all post-correction G/H interleavings, a
separately recorded application SQL-query E2E or actual D1 failure capture.
The 12/12 historical result above remains bound to its original SHA. See
[Canary closure and remaining release gates](M12_PRODUCTION_CANARY_20261016.md).
Stage3A files are restored; actual browser Reload/login remains user-pending.

Files:

| File | Role |
| --- | --- |
| `tests/realUserEnvironmentRuntime.test.ts` | Gated real-gVisor suite (E1–E5, G1–G5, H2/H3) |
| `tests/support/m12RealGvisorHarness.ts` | Gates, root validation, production-host guard, owned run directories, rootfs check, scan status, cleanup ordering |
| `tests/fixtures/m12-user-env-runtime/digest-server.cjs` | Fixture: reports presence + SHA-256 only, never a value |
| `tests/support/m12-test-host.sh` | Guarded setup / rootfs build / status / teardown of the dedicated test parent |
| `tests/m12RealGvisorHarness.test.ts`, `tests/m12TestHostScript.test.ts` | Portable safety tests (run in normal CI) |

## 1. Preconditions

- A **dedicated** Linux host or VM that has never run Peephole production.
  This is a mandatory precondition, not something the suite can prove. As a
  fail-closed backstop the suite refuses to start (no override) when it finds
  any of:
  - the fixed paths `/etc/peephole`, `/var/lib/peephole`,
    `/var/lib/peephole/{jobs,base-rootfs,artifacts}`,
    `/run/peephole/{secrets,db-credentials,user-env}`,
    `/var/run/peephole/runsc`;
  - any entry whose name starts with `peephole` (a unit such as
    `peephole.service` or `peephole-tenant-network.service`, a `.d` drop-in,
    or a timer) directly in one of systemd's system unit directories
    `/etc/systemd/system`, `/run/systemd/system`,
    `/usr/local/lib/systemd/system`, `/usr/lib/systemd/system`,
    `/lib/systemd/system`, or one level down in a `*.wants` / `*.requires`
    directory there.
  Each listing is bounded (4,096 entries); a path that cannot be inspected,
  or a directory that cannot be listed or is larger than the bound, counts as
  a marker. **Not covered:** user units, units under other names, a
  Peephole checkout or process without these paths, containers/VMs on the
  same hardware, and any former installation that was removed. Finding no
  marker never proves the host is safe to use.
- Root, cgroup v2, `net.ipv4.ip_forward=1`, and on `PATH`: `runsc`, `ip`,
  `iptables`, `ip6tables`, `findmnt`, `losetup`, `mkfs.ext4`, `mount`,
  `umount`, `debootstrap` (rootfs build only), Node 24 + this checkout with
  `npm ci` done.
- Disk: ~1.5 GiB for the rootfs plus ~1 GiB per concurrent sandbox (tests
  run sequentially). tmpfs: 16 MiB is ample.
- No production secret, token, database URL, or API key in the shell
  environment. The only value used is the synthetic
  `PEEPHOLE_E2E_SYNTHETIC_VALUE_2026` (not a credential) plus freshly
  generated M10/M11-shaped synthetic values.
- The suite creates host-global but test-owned network state (one netns,
  veth pair, and iptables chains per sandbox, recorded in a lease directory
  inside the test root) — another reason the host must be dedicated.

## 2. Read-only preflight

```bash
uname -a; id -u                        # Linux, uid 0
runsc --version; findmnt --version
for p in /var/lib/peephole /run/peephole /var/run/peephole \
         /etc/systemd/system/peephole.service; do
  test -e "$p" && echo "PRODUCTION MARKER PRESENT: $p"
done                                   # must print nothing
cat /proc/sys/net/ipv4/ip_forward      # 1
```

## 3. Setup (test-owned resources only)

Setup goes only through the guarded script, run as a script (never paste
its steps into an interactive shell). Choose a never-used parent that is not
a system directory and not under `/run/peephole`, `/var/lib/peephole`,
`/var/run/peephole`, `/run/netns`, or `/var/run/netns`:

```bash
sudo tests/support/m12-test-host.sh setup /srv/peephole-m12-test-20261012
```

`setup` refuses an existing path or a symlinked base directory, then
creates `<parent>/{workspace,runsc,tmpfs}` (0700), mounts a 16 MiB tmpfs
on `<parent>/tmpfs` and verifies its type, and writes a root-owned
read-only marker (`.peephole-m12-test-parent`: schema, random token, the
exact parent path). It prints the four `PEEPHOLE_M12_TEST_*` exports.

If any step after creating the parent fails (directory creation, the
mount, the tmpfs type check, or writing/finalizing the marker), `setup`
rolls back only what this run created: it unmounts its own tmpfs, removes
a partial marker, and removes the directories with a non-recursive
`rmdir`, and only while the parent is still the same inode. If it cannot
prove that (or `umount`/`rmdir` fails), it removes nothing further and
prints `setup failed; preserved for manual recovery: <parent>` with the
exact inspection and recovery commands. A path that already existed is
never touched.

Build the separate rootfs through the same script.
`build-base-rootfs.sh` refuses an existing output path and defaults
to the production path (see [rootfs build policy](ROOTFS_BUILD.md)), so the
script only ever passes it
`<parent>/rootfs`, and only after re-verifying the marker and that this
path does not exist yet:

```bash
sudo tests/support/m12-test-host.sh build-rootfs /srv/peephole-m12-test-20261012
```

The suite then requires that rootfs to contain `usr/local/bin/node`, empty
root-owned `0644` placeholders `run/secrets/{env,database-url,user-env}`, and
a root-owned `0555` `opt/peephole/secret-bootstrap.mjs` that is
**byte-identical** to this checkout's `scripts/gvisor/secret-bootstrap.mjs`
(a stale bootstrap that merely exists is refused).

## 4. Execution

```bash
export PEEPHOLE_REAL_GVISOR_TESTS=1
export PEEPHOLE_M12_REAL_GVISOR_TESTS=1
# The four exports printed by `setup`, e.g.:
export PEEPHOLE_M12_TEST_WORKSPACE_ROOT=/srv/peephole-m12-test-20261012/workspace
export PEEPHOLE_M12_TEST_RUNSC_ROOT=/srv/peephole-m12-test-20261012/runsc
export PEEPHOLE_M12_TEST_BASE_ROOTFS=/srv/peephole-m12-test-20261012/rootfs
export PEEPHOLE_M12_TEST_TMPFS_ROOT=/srv/peephole-m12-test-20261012/tmpfs

npx vitest run tests/realUserEnvironmentRuntime.test.ts 2>&1 | tee m12-real.log
```

Both gates must be exactly `1`; every `PEEPHOLE_M12_TEST_*` root must be an
existing, symlink-free directory, disjoint from the others and from every
production root (including any production override such as
`PEEPHOLE_USER_ENVIRONMENT_ROOT`). Nothing falls back to a default path.

Subsets (vitest `-t`):

| Scenario | Command | Covers |
| --- | --- | --- |
| M12 only | `-t "E1"` | Delivery, digest, platform env, `config.json`/argv/runsc/workspace/lease non-persistence, modes, tmpfs cleanup, repeated stop |
| M10 + M12 | `-t "E2"` | Independent `/run/secrets/env` + `/run/secrets/user-env`, no collision |
| M11 + M12 mounts | `-t "E3"` | Synthetic canonical `DATABASE_URL` + M12 file; **no PostgreSQL connectivity** |
| M10 + M11 + M12 mounts | `-t "E4"` | Three independent files; **no PostgreSQL connectivity** |
| No configuration | `-t "E5"` | Previous runtime path: no mount, no flag |
| Failure / cleanup | `-t "G"` | Natural exit, startup failure, bootstrap fail-closed (emptied and malformed file), independent cleanup, stale reaper |
| Ownership loss | `-t "H2"` | Abandoned live runtime reconciled by fresh test-root reapers, twice |

**Outside this 12-case harness:**

- **M11 + M12 with real PostgreSQL connectivity.** Requires the prepared
  host-local PostgreSQL 18 tenant used by
  `tests/realTemporaryDatabaseRuntime.test.ts`
  (`PEEPHOLE_M11_REAL_GVISOR_DATABASE_TESTS=1`); run that M11 suite
  separately for M11 connectivity. The separate combined scenario now exists
  in `tests/realCombinedEnvironmentRuntime.test.ts`; follow
  [its dedicated-host/PG runbook](M12_COMBINED_INTEGRATION.md). No passing
  execution receipt for that combined SQL path is supplied by this closure.
- **H1 — crash before START with an isolated supervisor process (not implemented here).** Needs a
  harness-owned child process that composes the control planes and is
  terminated by its own `ChildProcess` handle (never by name). The
  property (a fresh process has an empty broker → `CONFIGURATION_UNAVAILABLE`)
  is covered by portable tests only. No `SIGKILL` is sent by this harness.

## 5. Evidence

### Historical failure and completed follow-up (2026-10-13)

E1–E5 passed on the dedicated EC2 host. G1/G2/G3 reached their scenario
assertions but failed when owned cleanup called `stop()` after
`waitForExit()` had already deleted the container. G4/G5 passed; H2/H3
were not run. Scenario evidence printed before cleanup is not a test PASS.

The runtime now skips SIGTERM only after observing process exit, while
retaining shared container deletion and credential cleanup error reporting.
Use a source archive containing this fix on a newly approved dedicated host;
do not replay the old EC2 creation manifest. Complete sections 1–3 and the
AWS guard/timer checks before running these commands. Include `/usr/sbin`
and `/sbin` in the clean test PATH so host iptables is discoverable.

With the four explicit test roots exported as in section 4, execute G first
and H2/H3 only after G and its owned cleanup pass:

```bash
set -o pipefail
node node_modules/vitest/vitest.mjs run tests/realUserEnvironmentRuntime.test.ts \
  -t 'G[1-5]:' 2>&1 | tee "$EVIDENCE/G-recheck.log" &&
node node_modules/vitest/vitest.mjs run tests/realUserEnvironmentRuntime.test.ts \
  -t 'H2/H3:' 2>&1 | tee "$EVIDENCE/H2-H3-recheck.log"
```

Run under the same root, credential-free environment as the initial run.
Require six passing G cases and one passing H2/H3 case, their evidence
records, and clean parent status; retain failures and stop rather than
weakening cleanup. This follow-up was completed at `5ed0f92`: all six G
cases and H2/H3 passed, as did E1–E5 and parent teardown (12/12 total).
The initial failure is retained above as history, not the current result.

### Subsequent concurrent-exit correction (portable verification only)

The final review reproduced natural exit while a SIGTERM request is pending.
Even with successful deletion and credential cleanup, the failed signal
could make `stop()` report failure. The subsequent correction suppresses
that signal error only for a confirmed exit observed before forced cleanup
and successful deletion and credential cleanup. Live-process signal errors,
unknown/timed-out exits and cleanup failures remain errors; independent
cleanup failures are preserved. Deterministic portable tests cover the
interleavings and repeated `stop()`/`waitForExit()` calls. No AWS or real-gVisor
execution was performed for this correction. The commands above define the
remaining Linux lifecycle recheck; retain the historical 12/12 evidence at
its exact commit rather than attributing it to the newer branch HEAD.

### R5-1A pending-signal test addition (real execution still pending)

`G6` adds a test-only `PendingSignalProcessRunner` around the existing real
`NodeProcessRunner`; no production hook or runtime behavior changes. It holds
only the exact test-root/container SIGTERM request at the awaited runner
boundary. The host kill command has not started while held: this is not a
claim that a kernel signal syscall is suspended. The fixture's `/exit` then
causes actual natural exit, observed as exit code 0, and all three material
cleanups must finish before release. The unchanged runner then executes the
actual runsc kill against the deleted container; its nonzero, non-timeout
result must be tolerated only with that confirmed exit and successful cleanup.
The evidence record is emitted after outer owned-resource cleanup succeeds.

Portable tests validate this gate and M10/M11/M12 independent cleanup failure
handling; the existing forced-deletion/unconfirmed-exit and graceful-stop
regressions remain required. Portable PASS and an opt-in skip are not Linux
boundary PASS. G6 has not been executed on a real host by this implementation
phase. **B1 remains OPEN**, including journal non-leakage (R5-1B).

On a separately approved dedicated host, reuse the gates/roots above and run
`-t 'G6:'` in addition to the existing six G1-G5 cases and one H2/H3 case.
Require test exit 0, the `G6-pending-signal` evidence, real nonzero signal exit
code, and clean parent status. A missing boundary, timeout, skipped suite,
unreadable inventory or cleanup failure never closes B1. G6 uses synthetic
M11-shaped material only; it does not establish SQL connectivity or B2's
actual-server SIGKILL/startup recovery.

### R5-1B isolated journal adapter (portable verification only)

`tests/support/runM12JournalVerification.ts` is a test-only controller for
**a separately provisioned, credential-free Linux VM**. It does not provision
the VM, edit configuration, or create/start/stop any service. It was not run
against Linux/journald/gVisor in R5-1B. **B1 remains OPEN**; the actual journal
result is **NOT_RUN**, regardless of Portable/CI results.

This controller reuses the existing Vitest file, selecting `G[1-6]:|H2/H3:`:
six G1-G5 cases, G6's pending-signal boundary, and H2/H3 (eight selected cases).
It awaits the complete child, including Vitest error/reporting output and
`withEnvironment`'s independent stop/destroy/remove cleanup. Only then does it
write the end marker, synchronize the namespace and inspect its complete
record set. A failed child is still scanned and remains a failed lifecycle
run even if its journal scan passes. This does not add H1 or actual SIGKILL.

The isolation boundary requires all of the following; a directory name or
an operator boolean alone is not accepted as proof:

- Linux/root and both opt-in gates, plus the existing harness's Production-host
  marker refusal and explicit non-Production test-root preflight, before any
  control is written or journal namespace is read.
- A fresh, root-owned namespace `peephole-m12-<32 lowercase hex run id>` and
  identically named `.service`, used exclusively for this one invocation.
  The unit must be a `systemd-run` transient unit: live `Transient=yes`,
  `FragmentPath=/run/systemd/transient/<unit>` (root-owned, canonical, not
  group/world writable) and empty `DropInPaths`. Anything else is refused.
- The unit's live `LogNamespace`, `InvocationID`, `MainPID`, `ActiveState`,
  `StandardOutput=journal`, `StandardError=journal`, and both zero unit log-rate
  limits match the running controller. No `Environment` property is read.
- `/run/log/journal/<machine id>.<namespace>` and every ancestor are canonical,
  root-owned, non-symlink and not group/world writable. The source directory's
  device/inode is unchanged after collection.
- The root-owned namespace config is exactly `M12_JOURNAL_CONFIG` in the
  controller. `systemd-analyze cat-config` must show those same settings without
  overriding/unknown drop-ins: volatile storage, debug-level storage, disabled
  rate limits, no kernel reads, unchanged audit policy, no syslog/kernel/console/
  wall forwarding. Configuration is checked before and after the run.
- Every read record has the expected trusted `_NAMESPACE`, `_MACHINE_ID` and
  `_BOOT_ID`. The begin/control/end records additionally match the test unit,
  invocation and controller PID, appear exactly once and in order, and enclose
  at least one scenario record. The positive control is a distinct non-secret
  synthetic message deliberately written only to this isolated journal; M12
  material values are never deliberately logged.

The collector uses only `journalctl --namespace=<exact name> --sync`, followed
by `--namespace=<exact name> --no-pager --output=json --all`. There is no host
namespace fallback, wildcard/merged namespace, time/unit filter, tail count or
field projection. Commands are bounded to 10 seconds/4 MiB; parsing/scanning
has a 30-second budget and a 10,000-record bound. Nonzero exit, stderr warnings,
overflow, missing trailing record delimiter, malformed/null fields, split
`line-max` records, unreadable sources, source changes, absent controls or
empty scope prevent PASS. The tool decodes JSON escapes, repeated fields and
binary byte arrays before reusing `scanFileForRawValueStatus`; no journal
export is written to disk. `combineScanStatuses` retains FAIL over INCOMPLETE.

| Result | Required meaning |
| --- | --- |
| PASS | Proven source, observed working positive control, nonempty bounded scope, all records/fields inspected, neither M12 synthetic value found |
| FAIL | An M12 synthetic value was found, including when another field is incomplete |
| INCOMPLETE | Collection/isolation/coverage/control/completion cannot be proven; never a clean result |
| NOT_RUN | No native isolated journal execution (the R5-1B implementation result) |

Only status, run id, fixed scenario scope, counts, completion, lifecycle
success booleans and resource-audit statuses are emitted as
`[m12-journal-evidence]`. Require scan PASS, `scenarioPassed=true`,
`resourceAudit=PASS` and controller exit 0 (see the live resource audit below),
eight actual selected test passes, existing per-scenario evidence and readable
clean parent status within the scope that status can still observe. Keep
the safe evidence and test/source/tool-version identities; do not copy raw
journal records, assertion output, environment values or credentials into
release evidence. The deliberate control message stays in the isolated input.

**R5-2 approval/preparation, not performed here:** approve the dedicated VM,
existing test roots/rootfs/tmpfs/network prerequisites and one namespace-specific
config/test unit. The operator must establish that the config was installed
before the fresh namespace daemon started, that the namespace is not reused,
that no forwarding/log agents or other workloads/credentials are present, and
that its supported systemd version honors these settings. File checks cannot
prove an already running daemon reloaded a changed config, or reconstruct
discarded/vacuumed records. Preserve those bootstrap facts and stop if unknown.
Do not modify host-global journald settings or any Production unit. Unit setup
and lifecycle execution need the separate R5-2 approval; this PR supplies no
service installation/start/stop script.

**Test unit preparation (R5-2 only; transient unit required).** The
unchanged Production-host guard treats any `peephole*` entry in
`/etc/systemd/system`, `/run/systemd/system`, `/usr/local/lib/systemd/system`,
`/usr/lib/systemd/system` or `/lib/systemd/system` (including `.d` drop-ins
and `*.wants`/`*.requires` links) as a Production marker. A persistent unit file
such as `/etc/systemd/system/peephole-m12-<run id>.service` would therefore make
both this controller (`ISOLATED_JOURNAL_HOST_REFUSED`) and the G/H harness
preflight refuse the host. That refusal is intended and is not overridden.
Instead, start the unit with `systemd-run`, whose unit PID 1 writes under
`/run/systemd/transient/`, a directory the guard does not list. Do not write any
unit file, drop-in, enablement link or `systemctl set-property` change for it,
and do not rename it to avoid the guard. The controller re-checks `Transient`,
`FragmentPath` and `DropInPaths` before and after the run, so a persistent,
drop-in-modified or mismatched unit stays INCOMPLETE. A host with any real
Production marker is still refused even while a transient unit is running.

After approval, the operator writes a root-owned, mode `0600` environment file
outside every test root (for example `/root/m12-journal-<run id>.env`) holding
only the two gates set to `1`, the four `PEEPHOLE_M12_TEST_*` roots and
`PEEPHOLE_M12_TEST_JOURNAL_RUN_ID=<run id>` (no credential, token or Production
path), then starts the unit from the repository root, as root:

```sh
RUN_ID=<fresh 32 lowercase hex>
systemd-run --wait --collect \
  --unit="peephole-m12-${RUN_ID}.service" \
  --property=Type=exec \
  --property=LogNamespace="peephole-m12-${RUN_ID}" \
  --property=StandardOutput=journal --property=StandardError=journal \
  --property=LogRateLimitIntervalSec=0 --property=LogRateLimitBurst=0 \
  --property=EnvironmentFile="/root/m12-journal-${RUN_ID}.env" \
  --working-directory="$PWD" \
  <absolute Node 24 path> --import tsx tests/support/runM12JournalVerification.ts
```

The roots must come from the environment file, not `--setenv`: the live
resource audit below counts any other process whose argv names a test root,
and `systemd-run --setenv=..._ROOT=<root>` would be such a process (a
fail-closed FAIL, not a bypass). The exact namespace config
`/etc/systemd/journald@peephole-m12-<run id>.conf` must already exist (it is
not a unit directory entry). Before starting, confirm
`findProductionHostMarkers()` is empty on the VM and the transient directory
holds no other `peephole*` unit. Let systemd supply `INVOCATION_ID`; never
hand-forge it. `Type=exec` keeps the unit active while the command runs and
the controller rejects a wrapper PID in place of MainPID. Read the result from
the unit's `[m12-journal-evidence]` line and its exit status. Do not run this
entry point in a shell, on a general host or against Production. The
transient-path layout, `systemd-run` property support and `--collect` cleanup
are systemd behavior not exercised by the Portable mocks and must be confirmed
on the R5-2 VM.

**Mount namespace consequence and live resource audit.** `LogNamespace=` is
implemented with a unit mount namespace; systemd.exec(5) states it "disconnects
propagation of mounts from the unit's processes to the host" and that journal
namespaces "may hence not be used for services that need to establish mount
points on the host". In Production the preview runtime is not run this way, so
here its loop workspace mounts, credential tmpfs mounts, runsc `null-netns`
binds and `ip netns add` binds exist only inside the unit's namespace (host
mounts still propagate in). The harness and runtime then see one consistent
namespace, but the host does not see those mounts at all. When the unit stops,
systemd kills its cgroup and the namespace is released, which can silently
detach leaked mounts, kill leaked processes and free leaked network namespaces
together with their veth pairs. A clean host view after the unit exits is
therefore **not** evidence that the test cleaned up.

The controller therefore audits owned resources inside the still-running unit
(`tests/support/m12ResourceAudit.ts`; read-only, never deletes):

1. After the source/ownership checks and before the begin marker, a baseline
   records `/proc/self/mountinfo` mount points at or below the four test roots
   and strictly below `/run/netns`/`/var/run/netns`, and **requires zero**
   Peephole-shaped network state: `peephole-<n>` netns names, `veph<n>`/
   `vpph<n>` links, and `pp[eir]<n>` chains or `peephole-` comments in
   `iptables-save`/`ip6tables-save`. Lease files are deleted with the run
   directories, so this empty baseline is what attributes later matches to the
   run. An unreadable or non-empty baseline means the child is **not run**.
2. After the child (and its awaited cleanup) exits, even when it failed, and
   before the end marker:
   - mounts: the same set must equal the baseline exactly (new, stacked or
     vanished mounts FAIL). `ip`'s own `/run/netns` self-bind is tolerated.
   - processes: `/proc/self/cgroup` must be a single cgroup v2 `0::` entry
     ending in the exact unit, `/sys/fs/cgroup` must be cgroup2, and
     `cgroup.procs` of the unit cgroup **and every descendant cgroup**
     (bounded: 256 cgroups, depth 16) may contain only processes recorded at
     the baseline, matched by PID **and** `/proc/<pid>/stat` start time: the
     controller and its then-existing direct children (such as tsx's esbuild
     service). A baseline with any other process refuses the run; a new or
     PID-reused process afterwards is FAIL.
     Separately, every `/proc/<pid>/cmdline` except the controller's ancestry
     is compared (never emitted) against the four roots, which catches runsc
     processes that left the unit cgroup (runsc always gets `--root`).
   - network: the unit must share PID 1's network namespace (so link/rule
     inventories are the host's), and no Peephole-shaped netns name, veth or
     iptables/ip6tables entry may remain.
3. Each area is `PASS`/`FAIL`/`INCOMPLETE` independently; any unreadable,
   unparsable, oversized or failed inventory is `INCOMPLETE`, and
   `combineScanStatuses` keeps FAIL over INCOMPLETE. An audit failure or error
   never skips the end marker, journal collection or sentinel scan.

Evidence adds `scenarioRan`, `resourceAudit` (`PASS`/`FAIL`/`INCOMPLETE`/
`NOT_RUN`) and the three per-area statuses; `status` remains the journal scan
alone. The controller exits 0 only when `journalRunPassed` holds: journal
`PASS`, complete, positive control detected, child ran and exited 0, and
`resourceAudit=PASS`.

Limits of this audit, to be confirmed on the R5-2 VM: the cgroup check relies
on the unit's cgroup being the boundary of its processes (the current OCI
config sets no `cgroupsPath`; runsc placement is unverified on this host); a
process outside the unit cgroup whose argv names no test root, or an anonymous
network namespace not held by any remaining process, is not separately
enumerated; name patterns are shared with Production, which is why a non-empty
baseline is refused rather than diffed. External `m12-test-host.sh status` and
teardown remain required, but after the unit exits they prove only what
survives it: run directories, loop devices, iptables state, files and processes
outside the unit cgroup. They do not prove the absence of in-unit mounts,
in-cgroup processes or netns/veth leaks.

Coverage is the two fixed M12 synthetic values and the captured test invocation,
including its ProcessRunner/error/cleanup output. It does not prove M10's random
secrets, M11 credentials, arbitrary values, host memory, unallocated blocks,
unrelated units, future output after the boundary, or B2 startup recovery.
Outer host teardown/status is separate evidence and is not inside this scan;
under `LogNamespace=` it cannot replace the in-unit resource audit. **B1
remains OPEN** and the journal result stays **NOT_RUN** until R5-2 runs this on
a real host.
The old direct Vitest commands do not collect journal evidence. Reuse the
2026-10-16 Canary functional/normal Stop/cleanup/rollback evidence for its
original scope; it cannot fill these journal or pending-signal gaps.

API references: [journalctl namespace/JSON output/sync](https://www.freedesktop.org/software/systemd/man/latest/journalctl.html),
[trusted journal fields](https://www.freedesktop.org/software/systemd/man/latest/systemd.journal-fields.html),
and [namespace-specific journald configuration](https://www.freedesktop.org/software/systemd/man/latest/journald.conf.html).
Native version compatibility and actual collection remain R5-2 checks.

The existing direct-test log contains only safe codes, booleans, statuses, and paths:

- `[m12-real-preflight]` — gate booleans, the four roots, and the protected
  roots.
- `[m12-real-evidence]` — one record per scenario: `digestMatch`,
  `active`/`postStop` persistence status (`PASS`/`FAIL`/`INCOMPLETE`),
  cleanup booleans, `databaseConnectivity: "NOT_RUN"` for E3/E4.

Persistence status combines, per raw value, `config.json` (whole file), the
dedicated runsc state root (bounded scan; only a proven `null-netns` nsfs
mount is skipped), the mounted workspace tree, and the lease directory. Any
unreadable area yields `INCOMPLETE`, which fails the test. **Not inspected:**
unallocated blocks of the loop-backed workspace image, journald (no
isolated journal — `NOT_RUN`), and host memory.

Record for the report: the full log, `runsc --version`, kernel version, the
rootfs path and its bootstrap SHA-256 (`sha256sum
<parent>/rootfs/opt/peephole/secret-bootstrap.mjs`), and the final
output of `tests/support/m12-test-host.sh status <parent>` (each root must
list no `peephole-m12-*` run directory after a passing run, and the only
mount under the parent must be its tmpfs). `status` prints `INCOMPLETE` and
exits non-zero whenever the mount table or a root cannot be listed; an
INCOMPLETE status is never evidence of a clean parent.

### R5-3A B2 owned server crash and startup recovery (portable verification only)

H2/H3 above model ownership loss inside one test process; they are not a real
server crash. B2 needs the actual production server process to die by SIGKILL
and a fresh process to recover. `tests/realServerCrashRecovery.test.ts`
prepares that run; **it has not been executed. B2 remains OPEN and every real
crash/recovery result is NOT_RUN.**

**Production configuration change (approved minimal extension).**
`PEEPHOLE_NETWORK_LEASE_DIR` is now read by `services/production/config.ts`
and passed to the one shared `NetworkLeaseManager` in `server.ts` (startup
reaper and provisioner). Unset or empty keeps `/var/run/peephole/net-leases`
with no new validation, so existing deployments behave exactly as before. An
explicit value must be a canonical absolute path that does not equal, contain
or lie inside any other resource root (rootfs, bundles, runsc, generated
secrets, artifacts, database credentials, user environment). It is
string-level: do not point it through a symlink alias. Changing it on a host
that has live or crashed leases is not supported: the startup network reaper
then sees the old netns/veth/firewall objects as unowned and refuses to start
(fail-closed, nothing is skipped or deleted); a lease marker whose host
objects are already gone stays as an inert file under the old directory. No
lease migration procedure is defined. `PEEPHOLE_SMOKE_NETWORK_LEASE_DIR` must
match it.

**Fixture.** The harness (`tests/support/serverCrashHarness.ts`) spawns the
unmodified `services/production/server.ts` as `node --import tsx <entry>`
(no npm/tsx wrapper process) with a fresh allowlisted environment (the
operator environment is not inherited): every resource root inside the M12
test run directories, M12 on, M11 off, synthetic session/OAuth secrets, a
dedicated empty loopback `peephole_b2_test*` database, and a per-run nonce.
The database URL may carry no query string or fragment at all (not even an
empty `?` or `#`): node-postgres would let `?host=`/`?port=` and similar
parameters override the loopback host, so they are refused.
Ownership is proven from the ChildProcess handle plus `/proc`: direct-child
PPID, `/proc/<pid>/exe`, argv exactly `[node, --import, tsx, <entry>]`, the
nonce as an exact environ entry, and the `/proc/<pid>/stat` start time, which
is re-checked before every signal (PID reuse, replacement or an exited handle
is refused). No name search or broad PID selection exists.

**Boundaries (two previews).** The server runs one
`FullStackPreviewWorkerLoop`, which awaits `worker.run()`, and
`FullStackPreviewSupervisor.monitorLifecycle()` keeps that run alive while a
preview is ready. So once A is `ready` (route 200 through the artifact host)
its queue row stays `leased` and it holds the only orchestration slot. B,
admitted after that (its M12 values held only by the in-memory broker),
therefore stays `queued` with a `queued` queue row and never reaches START.
A Portable test drives the real loop to confirm B is not leased while A's run
is pending. Every wait checks its timeout result: A not ready, a rejected
admission, or B not settled as queued behind a leased A stops the run as
INCONCLUSIVE before any signal. The server is then frozen with SIGSTOP
(`/proc` state `T`) and the durable rows are read directly from the test
database. H2's boundary needs A=`ready`, route 200 and A's queue `leased`;
H1's needs B's parent and queue row both `queued`. SIGKILL is sent only when
both are proven; otherwise the server is resumed, stopped normally and the
run is INCONCLUSIVE. Only an exit by SIGKILL counts as a crash; a normal exit,
SIGTERM or timeout is INCONCLUSIVE. The fresh server is started only after a
confirmed SIGKILL exit (`freshStartupDecision`): with unprovable ownership, an
exit timeout, a normal exit or SIGTERM the first server may still be alive on
the same database, ports and roots, so no second server or recovery runs, H1
and H2 are recorded INCONCLUSIVE, and nothing more is signalled.

Every SIGSTOP, SIGCONT, SIGKILL and SIGTERM (including the normal stop of the
recovered server and teardown) is preceded by a full identity re-check (PID,
PPID, start time, executable, argv, nonce); on failure nothing is sent. If
the identity check right after spawn fails, the child handle is kept, the
child is never signalled, the run is INCONCLUSIVE, and the test roots are
preserved (not released) for manual inspection while any such child may be
alive. The resource inventory is taken only after a proven normal stop.

**Verdicts after a fresh, identity-proven restart.**

- H1 (B): PASS only for `failed`/`CONFIGURATION_UNAVAILABLE` with no
  user-environment file ever delivered. Becoming `ready` or delivered
  material is FAIL. `ORCHESTRATION_UNAVAILABLE`, a frontend failure or no
  terminal state is INCONCLUSIVE, not a substitute.
- Previews in `building_frontend`/`starting_backend` at a crash are failed
  with `ORCHESTRATION_UNAVAILABLE` by the reconciler. That is covered by the
  existing Portable reconciler tests, is not part of this real scenario, and
  never counts as H1.
- H2 (A): at the first moment the restarted API answers, A must already be
  `failed`/`ORCHESTRATION_UNAVAILABLE` (a `ready` answer is FAIL), its old
  route must not return 200, and its queue delivery must be cancelled or
  absent. After B is terminal and the recovered server stops normally, the
  owned inventory (loop devices, lease markers, runsc containers, Peephole
  netns/veth/iptables via the PR #67 `networkState`, M10/M11/M12 material
  files, new mounts) must all be 0; fresh startup reapers re-run must change
  nothing. Any unreadable area is INCONCLUSIVE; FAIL dominates.
- R0: with a generated-secret root that is not memory-backed, the server
  must terminate with status 1 after the physical reapers, without ever
  accepting a connection or logging the listener line (recovery failure
  keeps listeners closed).

Evidence lines `[b2-server-crash-evidence]` carry only scenario, verdict,
code, stages, counts and the source SHA, and are refused if they contain the
database URL, any session/OAuth secret or token, the nonce or a synthetic
user value. Child stdout is kept in memory (bounded) and stderr is drained;
neither is printed.

**Portable coverage (no real crash).** Config default/override/rejection,
lease-directory change refusal by the network reaper, single shared lease
manager wiring, process identity (wrong parent/executable/argv/nonce, wrapper
processes, PID reuse, exited handles), gate default-off, verdict tables,
evidence sanitization, a fresh broker returning nothing, and that the child
environment is accepted by the real production/API/OAuth parsers. On Linux
CI a harmless idle child (never the server, never SIGKILL) validates the
`/proc` identity parsing against the kernel.

**Linux run requirements (separate approval).** A credential-free,
non-Production VM with no Production marker; the M12 test parent and rootfs
from section 3; root; a dedicated empty loopback PostgreSQL database named
`peephole_b2_test*`; outbound access to the public fixture repository on
GitHub (unauthenticated, 60 requests/hour); and:

```bash
export PEEPHOLE_REAL_GVISOR_TESTS=1 PEEPHOLE_M12_REAL_GVISOR_TESTS=1 \
  PEEPHOLE_B2_REAL_SERVER_CRASH=1
export PEEPHOLE_B2_TEST_DATABASE_URL=<loopback peephole_b2_test* URL, no ?query or #fragment>
export PEEPHOLE_B2_TEST_FIXTURE='{"repositoryId":<id>,"owner":"<owner>","name":"<repo>","commitSha":"<40 hex>","frontendSourceRoot":"<dir>","backendSourceRoot":"<dir>","environmentNames":["<NAME>"]}'
node node_modules/vitest/vitest.mjs run tests/realServerCrashRecovery.test.ts
```

Not yet established on a real host: that the fixture reaches `ready`, that A
keeps its queue row `leased` so B is frozen as `queued`, the
actual SIGKILL/fresh-start behavior, reconciliation timing relative to the
first API answer, the inventory and repeated-reap results, and the R0 exit
path. Real-gate variables must be left unset in Portable runs: older
real-gVisor suites gate on a non-empty value, so `0` enables them.

## 6. Cleanup

Each test creates `peephole-m12-{workspaceRoot,runscRoot,tmpfsRoot}-*` run
directories with an owner marker, and removes them only after re-proving
ownership (in-memory run id + device/inode + marker), finding no owned disk
allocation, network lease, or container, reconciling the dedicated runsc
`null-netns` mount, and finding no mount inside. Otherwise it **preserves**
the directory and names it in the error.

After all runs, remove the dedicated parent only through the script:

```bash
sudo tests/support/m12-test-host.sh status   /srv/peephole-m12-test-20261012
sudo tests/support/m12-test-host.sh teardown /srv/peephole-m12-test-20261012
```

`teardown` runs under `set -euo pipefail` and stops at the first failed
check. It deletes nothing unless all of these hold:

1. the parent passes the same syntax and protected-path checks as `setup`,
   is an ordinary directory reached without symlinks, and holds a regular
   (non-symlink) marker naming exactly this parent;
2. it runs as root;
3. `workspace`, `runsc`, and `tmpfs` are ordinary directories that can be
   listed and hold no `peephole-m12-*` run directory (the harness preserves
   those when it cannot prove them clean; inspect them first);
4. no process names the parent on its command line except the script
   itself, its own ancestors (the legitimate launchers, e.g. `sudo` and its
   pty monitor, found by following `PPid` in `/proc/<pid>/status`), and its
   own descendants. Any other process -- such as a leftover `runsc` with a
   `--root` under the parent, even a sibling of `sudo` -- blocks teardown;
   it is reported by PID only (never its command line) and never killed. A
   process that exits during inspection is ignored; one that exists but
   cannot be inspected, an unreadable or empty `/proc`, or an ancestry that
   cannot be proven also blocks teardown;
5. `findmnt` can be read (otherwise it refuses), and the only mount under
   the parent is its own tmpfs; after unmounting it, the mount table must be
   readable again and show nothing under the parent, or the parent is
   preserved.

It then unmounts that tmpfs, re-checks that no mount remains, removes the
three now-empty children with a non-recursive `rmdir`, removes only
`<parent>/rootfs` recursively (`rm -r --one-file-system`, which does not
follow symlinks), removes the marker, and finally `rmdir`s the parent —
which fails, leaving everything else in place, if anything unexpected is
still there.

## 7. Failure recovery

Never restart or touch a production Peephole service for a test failure.

| Symptom | Action |
| --- | --- |
| `runsc delete` failed | `runsc --root <parent>/runsc/<run>/state list`; delete only listed ids with the same `--root`; never the default root |
| Mount busy / preserved run directory | `findmnt -R "<run dir>"`; unmount only those mount points; re-run removal |
| Namespace or veth remains | Read the lease files under `<workspace run>/network-leases`; remove only the netns/veth/chains named there |
| Credential tmpfs not empty | Inspect `<tmpfs run>/{user-env,secrets,db-credentials}`; `teardown` unmounts the dedicated tmpfs once no run directory or other mount remains |
| Process ownership ambiguous | Stop; do not kill by name. Identify only `runsc` processes whose `--root` is the dedicated state dir |
| Rootfs stale (bootstrap mismatch) | Build a new rootfs at a new path (section 3); never rebuild in place |

## Sequencing M11, M12 and the combined harness on one host (verified 2026-12-31)

One suite at a time; after each, check that no runsc process, loop, extra link, netns, iptables
rule, mount or tenant database/role remains and compare the host snapshot before acting on anything.
Order that worked at `main` `05d4447` (M11 7/7, M12 13/13, combined 1/1):

1. Create the test parent, the new rootfs and the dedicated PostgreSQL root with the guarded scripts;
   write the two attestations only after reviewing the host. Keep WSL alive for the whole session: the
   attestations are bound to the boot ID and `/run` is cleared on an idle restart.
2. M11 (`realTemporaryDatabaseRuntime`): needs `PEEPHOLE_M11_REAL_GVISOR_POSTGRES_URL` (TCP, locked
   host/port) and a test-specific `PEEPHOLE_GVISOR_BASE_ROOTFS`; the cluster needs the extra
   provisioner HBA rule for this phase only. It leaves an empty `/run/peephole`.
3. Remove that empty `/run/peephole` (prove it empty first). M12 and the combined harness refuse it.
4. M12 (`realUserEnvironmentRuntime`) with the four `PEEPHOLE_M12_TEST_*` roots; temporary `ip_forward=1`.
5. Drop the extra HBA rule so exactly three active rules remain, `pg_ctl reload`, then run the combined harness.
6. Teardown: stop the tenant PostgreSQL (fast), remove only `pphdb0`, run `m12-test-host.sh teardown <parent>`
   (needs `node` on PATH; it does not remove the PostgreSQL root), then remove the test-owned PostgreSQL root
   and credential file by exact path.

If a step fails or leaves residue, stop: preserve the evidence, do not retry or force-delete.

## Real production server readiness R0-R3 (`tests/realServerReadiness.test.ts`)

Opt-in harness for `/healthz` and `/readyz` of the unmodified `services/production/server.ts`, using the same
identity-verified child helpers as the B2 crash test (which it does not modify). **Executed once on a real host
(P4D, 2026-12-31): R0, R1, R2 and R3 PASS** on commit `4306169ba8cd827fbdaa9dcc6f3cb87535035729` (merged as #95),
after two attempts that the environment blocked before any scenario ran; see
"Preconditions verified at P4D" below. Verdict logic is in `tests/support/serverReadinessHarness.ts` and is covered
by portable tests.

| Scenario | Check |
| --- | --- |
| R0 | the server reaches its listening marker; `/healthz` is exactly `200 {"ok":true}` |
| R1 | after warm-up, 30 s of `/readyz` all exactly `200 {"ready":true}`; one `ready` log line, no later transition |
| R3 | on SIGTERM the `not ready (shutting down)` readiness line precedes `received SIGTERM`; every request **started after the harness saw that line** is a 503 `{"ready":false}` or a closed connection, never ready; exit code 0, no signal; no residue (entries beyond the idle baseline, containers, new mounts, netns, links, firewall rules). An HTTP 503 during the drain is recorded as OBSERVED/NOT_OBSERVED, never required, and the harness never closes a connection to avoid seeing a response |
| R2 | a second server started with `PEEPHOLE_HOST_DISK_RESERVE_BYTES = free - hard - job/2` (child environment only; nothing is written to any disk) starts, then `/readyz` is exactly `503 {"ready":false}` and the log names only `disk`. Before and after, the arithmetic and the production allocator rule (`hasAdmissionHeadroom(0)` true, `hasAdmissionHeadroom(job)` false) must both hold and free space must not move by more than `job/4`, otherwise the result is INCONCLUSIVE |

Gates (each exactly `1`, Linux): `PEEPHOLE_REAL_GVISOR_TESTS`, `PEEPHOLE_M12_REAL_GVISOR_TESTS`,
`PEEPHOLE_B2_REAL_SERVER_CRASH` and `PEEPHOLE_B2_REAL_SERVER_READINESS`. Required: root, no production
markers, the M12 test parent and rootfs, a dedicated empty loopback database named `peephole_b2_test*`
(`PEEPHOLE_B2_TEST_DATABASE_URL`), and `runsc` on the test process `PATH` (its directory is added to the
child's otherwise fixed `PATH`; runsc need not be installed system-wide). No GitHub fixture, preview or
tenant database is used.

**`net.ipv4.ip_forward=1` is needed from R0 on.** The production preflight refuses to start the server
(and therefore to listen) otherwise. The operator sets it for the run and restores it afterwards; the test
never changes it. If the server does not reach listening, R0 is INCONCLUSIVE with a fixed code
(`SERVER_EXITED_BEFORE_LISTENING`, `SERVER_NOT_LISTENING`, `RUNSC_NOT_ON_PATH`, ...), not FAIL.

R2 and R3 share one cleanup judgement: the server must be stopped with a re-verified identity (otherwise INCONCLUSIVE,
nothing is signalled), exit with code 0 and no signal (otherwise FAIL), and leave no test-owned resource (entries beyond the idle
baseline, containers, new mounts, netns, links, firewall rules). Any resource state that cannot be read, including an empty or
malformed `runsc list` output, is unknown and never counts as zero; only a successful command with a valid JSON `[]` or `null`
proves no containers (the same contract as the combined harness). R2 writes three evidence lines, `OBSERVATION`, `CLEANUP` and
`FINAL`: a readiness failure or inconclusive observation is the final result as it is, and a later cleanup problem is recorded
but never replaces it; only an observed PASS can be downgraded by cleanup.

Evidence lines are `[b2-server-readiness-evidence] {...}` with fixed codes and counters only; no log line,
path, size or secret is written. Not covered: worker-heartbeat staleness, a stuck maintenance tick and a hung
check (they cannot be induced safely without a product hook), the held-lease drain window and the busy-lease
soak (needs the GitHub fixture), database outage.

### Preconditions verified at P4D (real production server readiness run)

Two attempts ended in the harness preflight, before any scenario, for reasons of the environment (no verdict, no evidence
line). The third passed. These are the conditions that mattered:

1. **A clone owned by the user that runs the tests.** The harness must run as root and reads the commit with `git rev-parse HEAD`.
   In a clone owned by an unprivileged user git refuses ("detected dubious ownership") and the test ends with no evidence line.
   Create the clone as root (for example under `/root`, mode 0700, from a verified `git bundle`), check the owner, the exact HEAD,
   the git top level and a clean tree, and verify that plain `git rev-parse HEAD` works for root. **Do not weaken git's
   protection**: no `safe.directory` entry (global, system or through `GIT_CONFIG_*`), and no `chown` of someone else's clone.
   Confirm the `git config` entries stay untouched.
2. **netfilter tables must exist for the resource audit.** The existing audit (`tests/support/m12ResourceAudit.ts`) accepts "no
   firewall rules" only if `iptables-save` and `ip6tables-save` print a `COMMIT` line, never from an empty output. A freshly booted
   WSL (iptables 1.8.x on the nf_tables backend) has no table yet, so the harness stops with `RESOURCE_AUDIT_RULES_EMPTY`;
   read-only commands such as `iptables -S` do not create the tables. Earlier suites passed because the product's own network
   code, or the M11 suite before M12, had already created them. Do not change the audit.
   **Minimal initialisation used at P4D (needs the owner's approval for the run):**
   - record `iptables -V`, `iptables-save`, `ip6tables-save`, `iptables -S`, `ip6tables -S` and `nft list ruleset` first, and stop
     unless there are 0 rule lines, the backend is nf_tables, the chosen chain name is unused and no sandbox or container-runtime
     process is alive;
   - for IPv4 and then IPv6 create one uniquely named test-owned user chain in the `filter` table and delete exactly that chain at
     once (`-t filter -N <name>`, `-t filter -X <name>`); never attach it, never add or change a rule or a policy, never flush, never
     delete another chain, never change the backend or unload a module;
   - proof required before the real run: both `save` outputs contain `COMMIT`, 0 rule lines in both families, default policies
     still ACCEPT, the temporary chain is in no output, no other user chain, backend, modules and links unchanged, and the existing
     `networkState()` returns `{"namespaces":0,"links":0,"rules":0}`. If any of this cannot be shown, do not run the test.
   - the empty `filter` tables stay afterwards. Record them as a **structural change**, not as a test-owned resource; they are
     removed only by a WSL restart. Do not unload kernel modules or flush the firewall to remove them.
3. **Everything else of the M12 contract is unchanged**: test parent and new rootfs, a dedicated empty database
   `peephole_b2_test*` with a login-only role, the verified `runsc` not installed system-wide, `net.ipv4.ip_forward=1` only during the
   run, one run, no retry, host snapshots before and after, test-owned resources removed by exact path afterwards.
4. **Reading the result.** Decide from the six evidence lines (R0, R1, R3 and the R2 `OBSERVATION`/`CLEANUP`/`FINAL`), not from
   the exit code of the test process. The harness stores verdicts with fixed codes and counters; **the raw HTTP exchanges and the
   server's log lines are not stored**. R3's "HTTP 503 during the drain" is recorded as OBSERVED or NOT_OBSERVED: at P4D it was
   NOT_OBSERVED (an idle server closes its listener within milliseconds), which is allowed and must not be reported as observed.
   The R2 phase changes only the child process's `PEEPHOLE_HOST_DISK_RESERVE_BYTES`; no real disk is filled.
