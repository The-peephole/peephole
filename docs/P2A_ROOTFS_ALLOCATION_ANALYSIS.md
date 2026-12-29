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

## 4. Results (measured 2026-12-29; local WSL2 host; criteria of section 3 unchanged)

Evidence: the private P2A evidence folder (logs, scripts, SHA-256 list). Harness:
`scripts/perf/p2aViews.ts`, `p2aRootfsBench.ts`, `p2aIsolation.ts`.

### 4.1 Drift check and re-baseline (rule D and its addendum)

Drift check #1 missed the strict rule by 3–4 % (see the addendum above). The two
re-baseline invocations gave: R = 1 first job 21.5 / 22.4 s, W = 3 / R = 6 stock
makespan 37.8 / 38.6 s, median end-to-end 27.6 / 28.3 s. Pooled with the original
baseline the medians moved by −1.0 % (R = 1, n = 12), −0.0 % (makespan, n = 6) and
−0.8 % (median end-to-end, n = 6), all within the ±5 % fixed in advance: the
environment is **stable**. The first R = 1 job after a rest was 20.8–22.4 s in
4 of 4 invocations (original baseline run and the three drift checks) versus 16.5–18.6 s for the other R = 1 jobs — the first-position
slowdown is reproducible (cause still unknown). Pooled stock ranges for later
drift checks: R = 1 end-to-end 16.5–22.4 s; W3 × R6 makespan 37.5–40.0 s,
median end-to-end 27.6–29.4 s.

### 4.2 Security gates (7 candidates + 1 negative control, real gVisor, product OCI spec)

| Gate | node-child | cp -a | rsync | overlay | bind-ro | bind-rw (negative control) |
| --- | --- | --- | --- | --- | --- | --- |
| S1 hostile writes, uid 65534 and uid 0 (10 write attempts denied; `/workspace`, `/tmp` writable; base unchanged) | pass | pass | pass | pass | pass | pass |
| S2 6 concurrent sandboxes see only their own sentinel | pass | pass | pass | pass | pass | pass |
| S3 write through the job's rootfs path from the host does not reach the base | pass (private copy) | pass (private copy) | pass (private copy) | pass (lands in per-job upper) | pass (`EROFS`) | **fail, as intended** (base modified, then restored) |
| **S4 (as registered): tree digest equals the current copy's** | **pass** | **fail** | **fail** | **fail** | **fail** | fail |
| S5 `kill -9` of the allocator: leftover observable and removable by exact path | pass | pass | pass | pass (1 mount listed, removed by path) | pass (1 mount listed, removed by path) | pass |
| S6 privilege | pass (same root process) | pass | pass | pass (needs `mount`; same as `losetup`/`mount` today) | pass | pass |

The S1 response codes are **identical for every view**, i.e. the sandbox's read-only
guard is what denies the writes; S1 does not discriminate between candidates.
The control (today's `fs.cp` copy) and `node-child` are identical to each other
and differ from the **base image** in exactly three directory entries:
`var/cache/apt/archives/partial` (base uid 42, copy uid 0), `var/local` (base gid 50,
copy gid 0) and `var/mail` (base gid 8, copy gid 0). `fs.cp` does not preserve
ownership, which today's allocation silently does not either. `cp -a`, `rsync`, overlay
and bind-ro reproduce the base exactly, so under the registered wording of S4
("equals the **current copy's**") they fail, although the guest-visible behaviour
for uid/gid 65534 is the same (identical S1 results, none of the three directories
is accessible differently to a user outside groups 42/50/8). Original base image:
unchanged at the end of every run (metadata fingerprint and content digest).

### 4.3 Performance (B), 3 independent runs × 2 repetitions per cell, control in every run

Per-item median time to give one job its root filesystem view, ms
(median [min..max]; control noise in parentheses):

| N | control `fs.cp` | node-child | cp -a | rsync | overlay | bind-ro |
| ---: | --- | --- | --- | --- | --- | --- |
| 1 | 5 938 [5 775..6 120] (6 %) | 5 923 [5 836..6 096] — **not distinguishable** | **612** [549..711] (−90 %) | 909 [815..1 018] (−85 %) | **10** [5..36] | **12** [8..16] |
| 2 | 6 453 [6 122..6 576] (7 %) | 5 384 (−17 %) improved | 639 (−90 %) | 868 (−87 %) | 7 | 13 |
| 3 | 8 272 [7 698..9 068] (17 %) | 5 569 (−33 %) **unconfirmed** | 716 (−91 %) | 941 (−89 %) | 9 | 14 |
| 4 | 10 660 [10 446..10 889] (4 %) | 6 096 (−43 %) improved | 808 (−92 %) | 1 133 (−89 %) | 14 | 17 |
| 6 | 15 335 [15 169..16 658] (10 %) | 8 442 (−45 %) improved | **1 081** [910..1 239] (−93 %) | 1 533 (−90 %) | **16** [10..26] | **23** [18..28] |

Rule B (outside the control range, ≥ max(10 %, 2 × control noise), in all 3 runs, at
N = 1 **and** N = 6): `cp -a`, `rsync`, overlay and bind-ro **meet B**; `node-child`
**does not** (N = 1 not distinguishable). No cell of the control was noisy (> 30 %).
The size step (control `directoryLogicalBytes`, 3 independent runs × 3 reps): walk
971 ms (N = 1) … 3 029 ms (N = 6); `du -sb --apparent-size` 24 … 19 ms and an image-identity
cache 0.2–0.6 ms (the first call per process pays the ≈ 1 s walk): both **meet B**.
Destroy per item (not gating): copies 0.2–1.4 s (grows with N), overlay 9–17 ms,
bind-ro 4–8 ms. Node main-thread CPU during materialisation: control 0.6 → 1.0 cores, `cp -a`/`rsync` ≈ 0.01–0.03 cores, overlay/bind-ro 0.4–1.1 cores averaged over a 10–25 ms window (the mount child processes), i.e. negligible absolute CPU.

**Confound check (not part of the registered criteria):** `cp -a` returns after 1.1 s
for 6 concurrent copies against 10–11 s for `fs.cp`, but the kernel still writes the
same data afterwards: device writes 2.0–2.2 GB for both, about 730 MB of dirty
page cache right after the copies. Private-copy candidates therefore shorten the
job's critical path but **do not reduce write volume or the per-job disk
reservation**; only overlay/bind-ro remove it.

### 4.4 Outcome under the registered rules

* Gates A and rule B satisfied together by **no candidate**: `node-child` passes S4 but
  fails B; `cp -a`, `rsync`, overlay and bind-ro pass B but fail S4 as worded.
  **By rule C the registered result is "no recommendation".** This is not
  re-interpreted here.
* The S4 failure is caused by the wording (equality with the *current copy*) meeting a
  fact unknown at registration time (the current copy deviates from the base in three
  directory entries). That is reported as a finding of its own: **today's
  `fs.cp` copy is not identical to the trusted base image** (ownership of three directories).

### 4.5 Proposal for a decision by the maintainer (not applied; dated after the results)

If, and only if, the maintainer decides that S4 should read "equals the **base
image**" (S4b, which is what "trusted copy" intends), the evaluation above would give:
`cp -a`, `rsync`, overlay and bind-ro pass all gates and B. Applying choice rule C
(smallest change of the isolation model first) the preferred candidate would be
**`cp -a` run as a child process** (private copy kept, exact base metadata, −85 to −93 % of the
step, no new per-job mount, write volume unchanged); `rsync` is the same idea but
slower. Overlay and bind-ro are ≈ 100× faster and also remove the per-job copy
(350 MB written, 331 MB reserved) but change the isolation model to a shared base,
add one host mount per job (the same class of exposure as the P1B mount-namespace
incident), need reaper / accounting / formula changes, and bind-ro needs a rebuilt
base image containing `/workspace`. Directory size: `du` (stateless) or the identity
cache. Projection, **not measured end to end**: allocation 7.3 s → ≈ 0.7 s at W = 1 and
21 s → ≈ 1.1 s at W = 6, i.e. job end-to-end ≈ 17 s → ≈ 10 s and ≈ 34 s → ≈ 14 s; to
be verified with the P1 protocol after an implementation.

### 4.6 Limits of this proof of concept

Micro-benchmarks outside the product pipeline; one host, one kernel, one runsc; ext4
without reflink (reflink is therefore untested beyond "unsupported"); overlay /
bind-ro behaviour under a production reaper, accounting and concurrent
mount-namespace capture was not exercised; no end-to-end job with a candidate; 2 repetitions
per cell and 3 runs (n = 6) so no percentiles; the S4 wording problem above.

## 5. Decision of the maintainer (post-hoc, recorded after the results of section 4)

Date: 2026-12-29, after the measurements and the outcome of section 4.4 were
known. **Sections 3 and 4 are preserved unchanged**: the registered outcome under
S4 ("equals the current copy's") remains **"no recommendation"**, and the raw data
of the failed gate stays in the evidence folder.

1. **A follow-up criterion S4′ replaces S4 for the implementation phase only.** S4′:
   *the copy of the trusted base rootfs satisfies the intended security and
   filesystem contract of that base* — file types, modes (including setuid /
   setgid / sticky bits), numeric owner and group, symbolic-link targets, hard-link
   structure, extended attributes / ACLs (when present) and contents equal those of
   the base image; the top-level `dev` entry is omitted; `/workspace` (root, 0755)
   is added; timestamps are not part of the contract. This is a **post-hoc
   decision**; it is not retroactively applied to section 4 and does not turn any
   registered result into a pass.
2. **First implementation candidate: `cp -a` run as a separate process**, keeping the
   per-job private copy (no shared rootfs, no new per-job mount, no change of the
   isolation model).
3. Overlay and read-only bind remain **follow-up candidates** (shared-base models;
   not to be introduced now).
4. Constraints for the implementation: no weakening of isolation, no shared
   rootfs, no concurrency-policy change, no change of the baselines, no relaxed
   guards; the directory-size optimisation is a **separate change** whose effect is
   measured separately; PoC numbers are not product-wide gains.
