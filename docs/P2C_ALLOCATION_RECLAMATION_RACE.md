# P2C — allocation scan versus bundle destruction

Status: fix on branch `fix/p2c-allocation-reclamation-race` (from the verified P2B tip `a9a458b`,
PR #77). The directory-size cache is **not** part of it. **[measured]** = observed on the one local
WSL2 host (8 vCPU / 10 GB); nothing here is a production performance claim.

## 1. Defect

`createAllocation()` holds the allocation lock and sums every bundle's reservation by reading each
`peephole-<id>/.peephole-sandbox.json`; a Peephole-shaped bundle without a valid marker is treated as a
possible crash remnant and the scan **fails closed**. `destroyAllocation()` removed the bundle with a
recursive `rm` **without the lock**. A recursive remove deletes the marker while the directory is still
listed, so an admission that scanned in that window failed with
`ENOENT … lstat '<bundle>/.peephole-sandbox.json'` and an unrelated job ended `RUNNER_UNAVAILABLE`.
The orphan reaper's listing (`listOwnedAllocations()`) hit the same window.

## 2. Reproduction [measured, deterministic]

A test seam (`removeDirectory`) lets a test delete the marker and then pause the removal. Two tests
(`tests/sandboxDisk.test.ts`: admission and reaper listing during a half-removed bundle) fail before the
fix with the exact ENOENT of the size-cache runs (commit `5b2be93`). The same tests were run against the
three product variants (`sandboxDisk.ts` is byte-identical in all three):

| Variant | Commit | Result before the fix |
| --- | --- | --- |
| `fs.cp` (shipped, `main`) | `e7212c2` | both tests fail |
| `cp -a` (P2B) | `090ad12` | both tests fail |
| `cp -a` + size cache | `916cb36` | both tests fail |

So the defect is **pre-existing**. What is *not* shown: how likely it is in real timing on the
`fs.cp` product. The earlier W3 runs on `main` and on `cp -a` had 0 failures (`fs.cp`: 3 baseline
runs; `cp -a`: 114 jobs). The size cache made the allocation fast enough to reach the window in 4 of
4 W3 invocations; the slow `fs.cp` copy and directory walk had kept it unlikely.

## 3. Options

| Approach | Verdict |
| --- | --- |
| Take the lock around the whole destroy | correct but holds the lock for the whole recursive removal (seconds): serialises all allocation and risks the 10 s lock timeout. Rejected |
| Ignore ENOENT / count the bundle as 0 bytes | forbidden: hides real errors and can under-count the reservation. Rejected |
| Snapshot the directory list | does not help: the marker of a listed bundle still disappears. Rejected |
| Bounded re-read / retry in the scanner | cannot tell "being deleted" from "corrupt remnant" (both: directory present, marker absent); weakens fail-closed. Rejected |
| Separate reservation record from the bundle | larger redesign of the marker/ownership scheme. Rejected for now |
| **Atomic state transition: rename under the lock, then remove outside it** | **chosen**: minimal, keeps fail-closed, no long lock hold |

## 4. Fix

After unmount, loop detach and image removal (unchanged), `destroyAllocation()` takes the allocation lock,
re-proves ownership, renames `peephole-<id>` to `.peephole-destroying-<id>`, fsyncs the root, releases the
lock, and then removes the retired directory recursively. A name that matches neither bundle nor temporary
pattern is invisible to admission, reservation sums and the reaper's listing, so no reader sees a
half-deleted bundle. Contracts:

* **No under-count:** the reservation is released only after the image/loop/mount are gone; remaining bytes
  stay visible to `statfs` until removed. Admission while an old bundle is half-removed is therefore never
  more permissive than the free space.
* **No over-admission:** admission and the rename use the same lock (test: concurrent admissions plus a destroy).
* **Real errors stay errors:** a failing removal rejects `destroyAllocation()`; a corrupt live bundle still
  fails the scan.
* **Single release:** two concurrent destroyers: one succeeds, the other fails its ownership re-check.
* **Cancel / failure / crash:** a leftover `.peephole-destroying-<id>` is finished by
  `recoverAllocationLock()` (startup reaper) after checking exact name, ordinary directory, canonical path,
  no final bundle with the same id, no mount, no loop device. A symlink with that name is not followed.
* **Lock timeout:** if the lock cannot be taken, the bundle is left intact with its marker and can be retried.
* No change to isolation, concurrency defaults or the copier.

## 5. Tests

Before/after for the two reproduction tests: fail → pass. Added: concurrent double destroy releases once;
admissions racing a destroy never exceed capacity (Linux only: in-process lock contention renames the lock
directory, which Windows refuses); lock timeout leaves bundle intact and retryable; a real removal error
propagates, does not block admission and the leftover is finished at recovery; a corrupt live bundle still
fails closed; retired-name symlink not followed; retired directory with an attached loop device refused.

[measured] Windows 3 246 passed / 156 skipped; Linux (normal user) 3 317 passed / 85 skipped; the disk and
reaper tests passed 30 of 30 repeated runs on Linux (repetition is not the proof; the deterministic tests
are); real gVisor groups 15 + 5 + 4 + 1 + 13 passed on this tip with 0 residue and an unchanged base image
fingerprint. **Not run:** real temporary-database suite, M11/M12 combined harness.

## 6. Performance regression check [measured; R = 6; 3 runs per cell; P1 decision rule]

Same harness, host and protocol as P2B; P2B (`cp -a`) cells are the control.

| Cell | P2B median [min..max] | P2C fix median [min..max] | Verdict |
| --- | --- | --- | --- |
| W1 makespan | 65.5 [64.8..72.6] s | 62.0 [61.3..67.9] s | not worse |
| W3 makespan | 22.7 [21.2..25.6] s | 23.3 [22.7..26.9] s | not distinguishable |
| W6 makespan | 15.3 [14.0..19.7] s | 16.7 [14.5..20.2] s | not distinguishable |
| W3 / W6 end-to-end | 17.0 / 15.0 s | 17.6 / 16.4 s | not distinguishable |
| Peak dirty pages W3 / W6 | 1 017 / 1 072 MB | 935 / 1 013 MB | similar |
| Peak iowait W6 | 50.8 % | 48.3 % (up to 66 %) | similar (noisy) |

Failures 0 of 54 jobs, residue clean, same artifact digest, MemAvailable minimum ≥ 8.4 GB, swap 0,
rootfs fingerprint unchanged.

**Experiment (not part of the PR):** fix + size cache (`exp/p2c-fix-plus-size-cache`), W3 and W6, 3
invocations: 0 failures in 36 jobs (the size cache alone failed in 4 of 4 W3 invocations); the walk step
fell from 1.8 s to 0.83 s at W3, but makespan and end-to-end were not distinguishable from `cp -a`
(W3 23.5 s vs 22.7 s; W6 15.3 s vs 15.3 s). The cache therefore brings no measurable end-to-end gain here
and stays out.

## 6.1 Independent re-review after the first fix [measured]

A second review of the retire-then-remove design found one real defect and fixed it:
the retired directory is removed **outside** the lock, so startup recovery
(`recoverAllocationLock()`) can remove the same directory while a normal destroyer is still
removing it. The loser failed with ENOENT (a destroyer failing its job cleanup, or recovery
failing the startup gate). A deterministic Linux test (recovery runs while a destroyer is paused
half-way) failed before and passes after: removal of a retired bundle now ignores paths that vanish
underneath it, still propagates every other error, and must end with the path gone; recovery treats
a retired directory that has already vanished as finished. Reviewed and found sound: ownership
re-check under the lock, no symlink following, mount and loop checks before recovery removal,
single release, lock-timeout leaves the bundle intact.

## 7. Remaining issues / not verified

* The reaper's periodic listing is not under the lock: a bundle renamed between `readdir` and
  `realpath` still makes that pass fail closed (it retries next period). Not eliminated, only the
  marker-less window is.
* The periodic reaper does not retry a failed `.peephole-destroying-*` removal; only startup recovery does
  (the space is real and visible to `statfs`, and admission is not blocked).
* `destroyAllocation()` now depends on the allocation lock (10 s timeout).
* Linux-only lock-contention tests are skipped on Windows. No long soak and no low-memory run (not in scope).
* The rate of the original failure under real timing on the `fs.cp` product was not measured.

## Addendum (2026-12-31): the failure path of `createAllocation` and the lock contract

Found while writing the metrics support PRs: `createAllocation()` called `destroyAllocation()` from inside its own allocation lock after a failure that came after the
bundle had been published (a failing `fallocate`, a failed directory sync, the second free-space check). The lock is not re-entrant, so the cleanup waited for the 10 s
lock timeout and then failed; the caller received an `AggregateError` and a published bundle was left behind for the reaper. The contract of this document is unchanged and
is what the fix follows: the retirement (ownership proof, collision check, in-flight registration, the rename that releases the reservation) happens under the lock, the
slow recursive removal happens after it is released, and a retired bundle that could not be removed is finished by `reapRetiredAllocations()`.
The failure path now does the lock-needing part under the lock it already holds (`retireUnderLock`, also used by `destroyAllocation`) and the removal after releasing it.
