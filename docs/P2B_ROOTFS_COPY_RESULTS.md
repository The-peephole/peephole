# P2B — `cp -a` rootfs copy: contract differences, validation and measured effect

Status: implemented on a branch, **not merged**. Everything below marked
**[measured]** comes from the runs described in sections 4–6 on one local WSL2 host
(8 vCPU / 10 GB, ext4 on a virtual disk); **[projected]** values are labelled and
were not measured. None of this is a product-wide or cloud performance claim.

## 1. What changed

* `GVisorSandboxProvisioner.allocate()` no longer copies the base rootfs with the
  in-process `fs.cp`; `CpArchiveRootfsCopier` (`rootfsCopy.ts`) runs
  `cp -a -t <rootfs> -- <absolute top-level entries>` in a **separate process**
  through the existing `ProcessRunner` seam. The per-job **private copy is kept**
  (no shared rootfs, no new mount, no concurrency-policy change, isolation model
  unchanged). The top-level `dev` entry is still omitted.
* Safety properties (unit-tested): no shell; every source is an absolute path after
  `--`; relative / NUL / `..` / overlapping paths rejected before anything is
  created; an existing destination is refused; the copy must contain exactly the
  expected top-level entries; failure, timeout (default 120 s) and cancellation
  remove the partial copy before the error propagates (and the provisioner then
  destroys the allocation); only the exit code and the first diagnostic line
  (≤ 200 chars) are reported. `allocate()` has no `AbortSignal`, so cancellation is
  bounded by the timeout.
* The copy root receives the base root's mode and owner.

## 2. Behaviour differences between the old `fs.cp` and `cp -a` [measured on a synthetic tree, root, ext4]

| Property | `fs.cp` (before) | `cp -a` (after) |
| --- | --- | --- |
| File type, mode incl. setuid/setgid/sticky, mode 000 | preserved | preserved |
| Numeric owner/group of **files** | preserved | preserved |
| Numeric owner/group of **directories** | **lost** (becomes root) | preserved |
| Extended attributes, ACLs, file capabilities | **lost** (7 entries in the test tree) | preserved |
| Hard links | **broken** (3 names → 3 files) | preserved |
| Sparse files | **densified** (4 KiB → 50 MiB allocated) | preserved |
| Symbolic links (relative, absolute, dangling, loops) | verbatim | verbatim |
| FIFO / UNIX socket | **fails** (`ERR_FS_CP_FIFO_PIPE`, `ERR_FS_CP_SOCKET`) | preserved |
| Character / block device | silently becomes an **empty regular file** | preserved |
| Timestamps | reset | preserved |
| Odd names (spaces, newline, leading `-`, `--help`, Unicode, 255 chars, `$(…)`) | identical | identical |

Consequence for the real base image (9 300 files, 11 792 entries): the old copy
differed from the base in the ownership of three directories
(`var/cache/apt/archives/partial` uid 42, `var/local` gid 50, `var/mail` gid 8);
`cp -a` reproduces the base exactly. Neither the base nor the sandbox user (uid/gid
65534, not in groups 42/50/8) can observe a behavioural difference (identical
sandbox responses in the P2A isolation runs). The base has no xattrs/ACLs/file
capabilities, 4 hard-linked files and no special files outside `dev`, so for today's
image only directory ownership and hard links change. The intended contract of the
trusted base (S4′, section 5 of `P2A_ROOTFS_ALLOCATION_ANALYSIS.md`) is met by `cp -a`
and was not met exactly by `fs.cp`.

## 3. Verification [measured]

* Unit/integration tests added: `tests/rootfsCopy.test.ts` (argument construction,
  option-like names, unsafe paths, existing destination, empty/non-directory base,
  failure/timeout/cancellation/incomplete copy cleanup, provisioner wiring and
  allocation destruction on failure; real `cp -a` fidelity on Linux as a normal user;
  root-only ownership / device / sparse / timestamp fidelity).
  Windows: 3 239 passed / 153 skipped. Linux (normal user): 3 308 passed / 85 skipped;
  copier tests as root: 17/17. format, lint and typecheck clean.
* Existing real-gVisor security and integration suites, rerun against the `cp -a`
  copy on the product code identical to this branch, one root session each:
  sandbox (isolation, PID/memory/CPU limits, networking, lease reclamation) 15/15;
  adversarial script 5/5; backend runtime (egress denied, secrets, SIGTERM) 4/4;
  golden path (real network install/build/publish) 1/1; M12 user-environment 13/13
  on a parent whose rootfs was rebuilt by the official script (node and bootstrap
  hashes equal the production Canary record). Residue after every group: 0
  containers / processes / loops / veth / netns / iptables rules; the original base
  image's metadata fingerprint unchanged.
* All of the above (format, lint, typecheck, Windows and Linux suites, the five real-gVisor groups
  and the copier tests as root) were rerun on the final tip of this branch with the same
  results (Windows 3 239 passed; Linux 3 308 passed; real gVisor 15 + 5 + 4 + 1 + 13 passed).
* **Not run:** the real temporary-database suite and the M11/M12 combined harness
  (they need a tenant PostgreSQL cluster and a maintainer-written host attestation;
  the tenant cluster was disposed of earlier).

## 4. Experiment-condition equivalence [measured]

| Item | Value (identical before and after every invocation) |
| --- | --- |
| Base rootfs | 11 792 entries, 9 300 files; logical size 331 208 107 bytes = **331.2 MB (decimal) = 315.9 MiB**; allocated **345.0 MiB = 361.8 MB (decimal)** |
| Unit note | earlier documents wrote "346 MB" for the allocated size; that is MiB (≈ 345–346 MiB), not the logical size |
| Hashes | node sha256 `89af8424…`, bootstrap `3b69f061…` (= production Canary), metadata fingerprint `f3f4dc55c8200feb` |
| Versions | kernel 6.18.58.1, runsc release-20261228.0 (sha256 prefix `d1395e323949a808`), Node 24.20.0, GNU cp 9.4 |
| Fixture | static fixture commit `4a2c3b78…`; every ready job (all invocations) had the same artifact digest `ba93e0c3…` |
| Protocol | P1 plans, 3 min rest before each invocation, `wsl-pro.service` stopped during runs, guards unchanged, same plan orders (first-position effect reproduced) |
| Baseline | accepted P1 R = 6 cells (3 runs); same-session control = unchanged product with the new harness (2 invocations) |

The control (unchanged product) did not drift from the accepted baseline:
makespan −2 % (W1), −4 % (W6), +1 % (stock W3); all "not distinguishable".

## 5. Results [measured] — R = 6 requests, cold cache, instrumented, 3 independent runs

Median [min..max]; baseline = accepted P1 cells. "IMPROVED" follows the P1 rule
(median outside the baseline range, ≥ max(10 %, 2 × baseline noise), all three runs
below the baseline minimum). Cells whose baseline noise is too large stay
**unconfirmed**; the rule was not changed.

| W | makespan s: before → after | jobs/min | median end-to-end s | allocate ms |
| ---: | --- | --- | --- | --- |
| 1 (shipped default) | 100.5 [100.3..110.0] → **65.5** [64.8..72.6] (−35 %) | 3.6 → 5.5 | 58.5 → 39.3 (−33 %) | 7 327 → 1 659 (−77 %) |
| 2 | 52.8 [52.5..53.0] → **34.2** [32.6..34.8] (−35 %) | 6.8 → 10.5 | 34.6 → 21.5 (−38 %) | 8 224 → 2 002 (−76 %) |
| 3 | 39.1 [37.4..44.8] → **22.7** [21.2..25.6] (−42 %) | 9.2 → 15.9 | 28.3 → 17.0 (−40 %, *unconfirmed*: baseline noise 27 %) | 11 971 → 2 667 (−78 %, *unconfirmed*: baseline noise 58 %) |
| 4 | 39.6 [39.2..40.9] → **23.3** [23.2..25.3] (−41 %) | 9.1 → 15.5 | 23.3 → 13.1 (−44 %) | 14 762 → 3 185 (−78 %) |
| 6 | 30.6 [30.5..34.1] → **15.3** [14.0..19.7] (−50 %) | 11.8 → 23.6 | 30.0 → 15.0 (−50 %) | 21 235 → 4 819 (−77 %) |

* The copy step itself: 6.2 → 0.58 s (W1) and 17.9 → 1.3 s (W6) (−91…−94 %). What
  remains of `allocate` is the unchanged size walk (≈ 1.0 s at W1, ≈ 3.5 s at W6).
  `destroy` is not distinguishable.
* Stock composition, W3 × R6: makespan 38.6 → 22.6 s (−41 %), median end-to-end
  29.3 → 17.2 s (−41 %): the gain is not an artefact of the instrumented composition.
* Single job (R = 1): 6 jobs after the change 13.4–16.2 s (median 14.0 s) against
  16.5–24.1 s (median 17.8 s) for the 6 same-session control jobs: every new value is
  below every control value (the rule for noisy cells), −21 %. Against the accepted
  baseline cell (noise 23 %) the same difference is *unconfirmed* by the rule.
  The allocation phase of a single job went from ≈ 7.8 s to ≈ 1.9 s.
* Failures: 0 of 114 jobs; residue clean after every condition; artifact digests
  identical.

### 5.1 Side effects [measured, same harness, control n = 2 per cell]

| Metric | W1 before → after | W6 before → after | stock W3 before → after |
| --- | --- | --- | --- |
| Peak dirty page cache | 107 → **444 MB** | 576 → **1 072 MB** | 317 → **923 MB** |
| Device writes in the condition + 30 s | 2 735 → 897 MiB | 2 884 → 2 837 MiB | 2 789 → 2 477 MiB |
| Peak iowait | 9.6 → 10.1 % | 28.6 → **50.8 %** (up to 72 %) | 20.6 → 22.9 % |
| Peak disk utilisation | 80 → 61 % | 100 → 100 % | 98 → 100 % |
| MemAvailable minimum, swap, memory PSI | unchanged (≈ 8.4–9.0 GB, 0, 0) | unchanged | unchanged |

A faster copy defers its writes: dirty pages peak about 2–3× higher and I/O is more
concentrated (iowait doubles at W6). At W1 the copies are often deleted before they
are written back, so device writes fall by two thirds; at W6 the write volume is
unchanged. On a host with 2 GB of RAM the kernel's dirty-page limits would throttle
such bursts; **this was not measured**.

## 6. The separate directory-size change [measured] — **not accepted**

`CachedBaseRootfsSize` (branch `perf/p2b-size-cache`) caches the admission size per
image identity. At W1 the pre-allocation step fell from ≈ 1 000 ms to **14 ms**
(allocate 1.6 → 0.67 s, one condition, indicative). **In 4 of 4 invocations at W3 (3 chain runs + 1 diagnostic rerun) one
second-wave job failed after ≈ 0.1 s with `RUNNER_UNAVAILABLE`** (A1, same cell: 0 of
3), and the harness guard stopped the run, so the protocol's three independent runs
were not obtained and the effect is **unconfirmed**.

Cause (error message captured; mechanism read from the code, not yet reproduced by a
dedicated test): `ENOENT … lstat '<bundles>/peephole-<id>/.peephole-sandbox.json'`.
`createAllocation()` holds the allocation lock while it scans every bundle's marker
(`sumReservedOutsideBytes` → `listOwnedAllocations`), but `destroyAllocation()` removes
a bundle **without that lock**; a scan that meets a bundle being deleted fails closed
and the allocation — hence the job — fails. This is a **pre-existing race**: the slow
size walk used to keep allocations away from other jobs' destroys. It is reachable
today whenever one worker allocates while another destroys (W ≥ 2, and in the shipped
configuration between the static, backend and full-stack loops that share the disk
manager). With the `cp -a` change alone no failure occurred in 114 jobs, but a faster
allocation makes the race more likely; **fixing it (scan tolerant of vanishing bundles,
or destroy under the lock) is a prerequisite, is security-relevant, and is not part of
this change.**

## 7. Projections [not measured]

* With both changes the single-job end-to-end time would be ≈ 13 s (14.0 − ≈ 1.0 s of
  walk) instead of the measured 14.0 s (≈ −27 % against the 17.8 s control, versus the
  measured −21 %). The earlier P2A projection (≈ 10 s) assumed a ≈ 0.7 s allocation
  that is only reachable with the size cache.
* Effects on a 2 vCPU / 2 GB host, on other filesystems and in production are unknown.

## 8. Limits

One host, one kernel, one runsc, one fixture; instrumented harness (stock cells agree);
n = 3 independent runs per cell, n = 2 for the same-session control; the first
condition after a rest is slower in both arms; the P1 baseline predates the
dirty-page columns, so side effects are compared with the same-session control only;
no end-to-end test with the HTTP API; no run with the tenant database / combined
harness.
