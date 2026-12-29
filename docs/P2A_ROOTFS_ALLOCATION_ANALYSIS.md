# P2A — Per-job base-rootfs allocation: analysis, candidates and pre-registered criteria

Status: **analysis and proof-of-concept only. No product runtime code is changed
and none is proposed for implementation in this document.** Measurements use the
environment and protocol of `docs/P1_BASELINE_PROTOCOL.md`; local WSL2 numbers
are not cloud numbers.

## 1. What the current allocation does and what it promises

`GVisorSandboxProvisioner.allocate()` (services/preview-worker/gvisor/gvisorSandboxProvisioner.ts):

1. `directoryLogicalBytes(baseRootfsImage)` — a recursive `readdir` + `lstat` walk of
   the whole base image (9 300 files, 1 787 directories, 697 symlinks, 331 MB logical)
   used **only for admission accounting** (`expectedOutsideBytes`).
2. `diskManager.createAllocation()` — preallocates the fixed-size `workspace.img`.
3. `fs.cp(base, <bundle>/rootfs, { recursive, verbatimSymlinks, filter })` — a full
   private copy; the filter drops the top-level `dev` entry entirely (no `/dev`
   directory exists in the copy; runsc supplies `/dev` as tmpfs).
4. `mkdir <bundle>/rootfs/workspace` (mode 0755) — the **mount point** for the
   loop-backed ext4 workspace; the base image does **not** contain `/workspace`.
5. `updateReservedOutsideBytes`, then `mountWorkspace()` (`losetup`, `mkfs.ext4`, `mount`).
6. On `destroy()`: `rm -r` of the whole bundle (including the copied rootfs) after
   umount/detach verification.

Documented contract (docs/SANDBOX_DISK_SECURITY.md, ociConfig.ts):

* "Copied base rootfs — per-allocation host directory — OCI root is read-only"
  (`root: { path: "rootfs", readonly: true }`), guest uid/gid 65534, only
  `CAP_NET_BIND_SERVICE`, `noNewPrivileges`.
* Every OCI bind-mount destination must already exist in the read-only root:
  `/workspace` (created by step 4), `/etc/resolv.conf` and the three credential
  placeholders `/run/secrets/{env,database-url,user-env}` (baked into the base).
* Host-disk admission and the planning formula include the **base-rootfs logical
  bytes per running job**: `host reserve + N × (workspace + base-rootfs + 150 MiB)`.
* The base image is built by `build-base-rootfs.sh` (new canonical path only, never
  overwritten, root-owned; M12 checks its Node and bootstrap hashes).

Security meaning of the copy (inferred, to be preserved or consciously replaced):
guest read-only is enforced inside gVisor; the **per-job private copy additionally
bounds the blast radius** of a hypothetical sandbox/gofer write primitive to one
disposable directory. A design that shares the base across jobs removes that
bound unless the kernel enforces read-only (or copy-on-write) below the sandbox.

Observed constraints on this host: the bundles filesystem is ext4 (`cp
--reflink=always` fails: no reflink); `overlay` is available; coreutils 9.4 and
rsync are installed; the base has no xattrs/capabilities, 4 hard-linked files,
8 setuid files (made inert by `noNewPrivileges`).

## 2. Candidates

| ID | Idea | Isolation model vs today | Needs product change later |
| --- | --- | --- | --- |
| C0 | `fs.cp` in the worker process (**current**, control) | private writable copy | – |
| C1 | `fs.cp` in a child process per copy | unchanged (private copy) | small |
| C2 | coreutils `cp -a` (child process) minus top-level `dev` | unchanged (private copy); metadata fidelity must be proven equal | small |
| C3 | `cp -a --reflink=auto` | would be unchanged; **unsupported on ext4** (falls back to C2) | filesystem choice |
| C4 | overlayfs per job: lower = base (read-only, shared), upper/work = tiny per-job dirs, merged = `<bundle>/rootfs`; `mkdir /workspace` lands in the upper layer | shared lower, kernel-enforced COW: writes cannot reach the base | medium (mount/unmount in allocate/destroy, reaper, accounting) |
| C5 | read-only bind mount of the base per job | shared, kernel-enforced read-only; **requires `/workspace` baked into the base** (new rootfs build) | medium + base rebuild |
| C6 | rsync `-a` (child process) | unchanged (private copy) | small |
| D0 | directory-size walk in Node (**current**) | n/a (accounting only) | – |
| D1 | `du -sb --apparent-size` (child process) | n/a | small |
| D2 | size cached per base identity (realpath, dev, ino, mtime/ctime of the image root) | n/a (accounting only; a stale value affects reservation, not isolation) | small |

## 3. Pre-registered decision criteria (fixed before any P2A measurement)

**A. Security gates — binary; a candidate that fails any gate is rejected whatever its speed.**

* S1 After hostile writes from inside a real sandbox (root, `/usr`, `/etc`, `/opt`,
  bootstrap file, symlink creation, remount attempt), the digest of the base
  image is unchanged and the sandbox cannot write outside `/workspace`, `/tmp`,
  `/dev/shm`.
* S2 With 6 concurrent sandboxes on the same base, no sandbox can observe a
  sentinel written by another.
* S3 Defence in depth: **if the sandbox's read-only guard were absent** (the job's
  rootfs path mounted/used read-write), a write must not reach the base. Private
  copies and overlay satisfy this by construction; a plain read-write bind does
  not and is only acceptable with a kernel read-only mount.
* S4 Guest-visible equivalence: the tree digest (type, mode, uid, gid, size,
  symlink target, sha256 of content; excluding mtime and the top-level `dev`)
  equals the current copy's, plus `/workspace` (root, 0755).
* S5 Cleanup is observable and fail-closed: after normal destroy and after
  `kill -9` of the allocating process, every leftover is identifiable by exact
  path/mount listing and removable by an exact-path unmount/remove, as with loop
  devices today.
* S6 No new privilege beyond the root process that already does `losetup/mount`.

**B. Performance — per the P1 protocol.** For the rootfs step (walk + copy or its
replacement) at N = 1, 2, 3, 4, 6 concurrent allocations, ≥ 3 independent runs
in rotated order, each run also containing the C0 control in the same session.
A candidate "improves" a cell only if (a) its median lies outside the control's
[min..max] of that cell and (b) the relative change is ≥ max(10 %, 2 × the
control's relative noise (max − min)/median in that cell). A cell whose control
noise exceeds 30 % is **noisy**: an improvement there is *unconfirmed* unless
every candidate sample is below every control sample. Report medians with ranges
and n; no percentiles below n = 30. Cells are never re-grouped, re-defined or
re-weighted after seeing results.
Also reported (not gating): destroy cost, host write volume, Node main-thread CPU,
iowait / disk utilisation.

**C. Choice rule.** Among candidates that pass all of A and meet B at N = 1 and
N = 6, prefer the **smallest change of the isolation model** (private copy ≻
overlay with read-only lower ≻ read-only bind), then the larger improvement. A
shared-base candidate is recommended over a private-copy candidate only if the
private-copy candidates fail B. If no candidate passes, the result is
"no recommendation".

**D. Drift check before any P2A measurement (protocol §4.2):** on the unchanged
product, R = 1 stock × 3 and W = 3 / R = 6 stock × 1; each value must lie in the
baseline range of its cell, otherwise re-baseline first.

### D-addendum (written after drift check #1 and before the re-baseline runs)

Drift check #1 (2026-12-29 12:08–12:11, unchanged product at `e7212c2`,
`wsl-pro` stopped, 3 min rest): R = 1 stock end-to-end 21.7 / 17.9 / 17.8 s
(baseline range 16.5–20.8: the first job is 0.9 s above), W = 3 / R = 6 stock
makespan 40.0 s (baseline stock range 37.5–38.7) and median end-to-end 29.4 s
(baseline stock range 28.8–29.3). Read strictly, rule D is **not satisfied**. The
stock baseline cells are narrow (n = 3, ≈ 3 % spread) and the first job after a
rest is known to be slow (P1B §5.3), so this is not yet evidence of an
environment change, but the rule says to re-baseline first.

Re-baseline procedure (fixed now): two more independent invocations with the same
plan (`stock:1:1,stock:1:1,stock:1:1,stock:3:6`, ≥ 3 min rest each).
The environment is called **stable** if the pooled stock cells (original baseline
plus all drift invocations) have medians within ±5 % of the original medians;
otherwise every P2A result is reported as "measured on a shifted environment".
The pooled ranges replace the stock-cell ranges for later drift checks. The P2A
candidate-vs-control comparison of criterion B is unaffected either way because
every run contains its own same-session control.
