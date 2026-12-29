# P1B — Fetching-phase bottleneck isolation and worker-count comparison

Status: **measurement only**. No product runtime code and no concurrency
policy was changed. All numbers are from one local WSL2 host (8 vCPU / 10 GB,
desktop CPU, virtualized disk) and must **not** be read as cloud production
performance. Statements are labelled **[confirmed]** (reproduced by an
independent measurement), **[observed]** (seen in the data, mechanism not
isolated) or **[unknown]**.

## 1. Errata for P1A (`docs/P1A_PERF_BASELINE.md`; original left unchanged)

| # | P1A statement | Verified fact |
| --- | --- | --- |
| 1 | "42 jobs" vs the table's request counts | 42 = Σ(R × waves) = 3+3+6+4+6+8+12; the table column R lists requests *per wave* (sum 25). One more pipeline job ran (the warm-cache seed), so **43** pipeline jobs executed; the 20 warm requests were cache hits (no pipeline). Recomputed from raw events: 42 unique job IDs, 42 `ready`, 0 failed. |
| 2 | Throughput formula | jobs/min = (Σ requests of waves) / (Σ wave makespans). Re-derived two other ways (total jobs ÷ step wall time, which includes settle time): within 1–4 %. |
| 3 | "I/O PSI up to 9.5" | 9.5 is the maximum **inside step windows**; the whole-run maximum was 17.4 (cool-down/warm phase). |
| 4 | "`fetching` = archive fetch + sandbox allocation" | Correct as a list, but the split is now measured: download ≈ 0.2 s, **allocation ≈ 7 s of which the base-rootfs copy dominates** (section 4). Extraction is *not* in `fetching`; it happens at the start of `installing` (13–76 ms). |
| 5 | Candidate causes "loop-image creation / mkfs / codeload download" | **Refuted**: `losetup + mkfs.ext4 + mount` ≈ 35–55 ms; download ≈ 0.2 s, flat across W. |
| 6 | "Throughput saturates between W = 4 and 6" | Qualified. With **R fixed at 6** (this study) W = 6 gives 11.8 jobs/min vs 9.1 for W = 4: the P1A comparison used R = W with two waves and was confounded by wave quantization (see 5.2). |
| 7 | "≈ 0.2 GB real memory per sandbox" | Derived from MemAvailable drop (9.33 GB → 8.30 GB over 6 sandboxes = 173 MB); the harness's per-sandbox cgroup memory probe in P1B matched no cgroup (names are not 32-hex) and reported 0 — per-sandbox memory is **not directly measured**. |

## 2. Method

* Harness `scripts/perf/p1bBench.ts` composes the production classes (PostgreSQL
  queue/store/quota/cache, gVisor provisioner, veth/NAT, loop-backed disk) with
  W `PreviewWorkerLoop`s on a dedicated database and test-owned directories.
  Two worker compositions are run under identical load: **stock**
  (`composeProductionWorker`) and **instr** (same classes, hand-assembled with
  timing decorators on every port and a timing `ProcessRunner`).
* Segments: `allocate`, `fetch`, `extract`, `install_total`, `build_total`,
  `resolve`, `publish`, `destroy` (runs *after* the job is marked ready and
  occupies the worker), `worker_run`; every external command is timed
  (`fallocate`, `losetup`, `mkfs.ext4`, `mount`, `umount`, `runsc run`, `ip`,
  `iptables`). The allocate sub-steps are derived from the command timeline:
  *walk* = `allocate` start → `fallocate` start (`directoryLogicalBytes`),
  *copy* = `fallocate` end → first `losetup` (`fs.cp` of the base rootfs),
  *mount* = first `losetup` → `allocate` end.
* Host sampling every 250 ms: CPU busy/iowait, disk util / write MB/s, network
  rx, MemAvailable, swap, PSI, load, PostgreSQL probe latency, and the Node
  process's per-thread CPU. Host values per segment are **host-wide averages
  inside that segment's time windows**, not per-process figures.
* Design: R = 6 fixed; W ∈ {1,2,3,4,6}; **3 independent runs** (separate
  process, database and directories; ≥ 3 min rest before each), with the order of
  W rotated per run; R = 1 baseline with stock/instr alternating (ABABAB).
  A network probe (codeload and npm registry) precedes every condition; an
  idle-load gate precedes every condition.
* Safety guards unchanged from P1A (MemAvailable, swap, PSI, PostgreSQL probe,
  failed job, residue; per-condition 300 s cap). Thermal/clock inputs remain
  **not valid** (ACPI zone constant, clock constant), so no long continuous
  load was run: every condition is a burst of 20–110 s followed by ≥ 20 s rest,
  the three R = 6 runs were ≥ 3 min apart (the R = 1 baseline had no pre-rest; the copy and 2-CPU runs 2 min).

## 3. Fetching-phase breakdown (R = 1, instrumented, n = 3, median ms)

| Segment | ms | Share of the 16.5 s job |
| --- | ---: | ---: |
| allocate (total) | 7 412 | 45 % |
| &nbsp;&nbsp;directory walk (`directoryLogicalBytes`) | 1 030 | 6 % |
| &nbsp;&nbsp;**base-rootfs copy (`fs.cp`, ~346 MB, ~11.8 k files)** | **6 345** | **38 %** |
| &nbsp;&nbsp;loop + `mkfs.ext4` + mount | 34 | 0.2 % |
| fetch (GitHub codeload archive) | 182 | 1 % |
| extract (in `installing`) | 28 | 0.2 % |
| install (`npm ci` in sandbox, incl. network) | 6 729 | 41 % |
| build (`npm run build`) | 1 435 | 9 % |
| destroy (after `ready`, holds the worker) | 733 | — |

gVisor sandbox create + start + exit of a trivial command: **31–38 ms**
sequential, 44–50 ms with 6 in parallel **[confirmed]** — the ~5–6 s of each
`runsc run` is the npm workload, not sandbox boot.

## 4. Why `allocate` grows with W

R = 6, 3 independent runs each (median [min..max]):

| W | makespan s | jobs/min | e2e median s | allocate ms | walk ms | **copy ms** | fetch ms | install ms | build ms | destroy ms |
| ---: | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 100.5 [100.3..110.0] | 3.58 [3.27..3.59] | 58.5 [57.9..66.6] | 7 327 | 1 002 | 6 177 | 197 | 6 612 | 1 474 | 743 |
| 2 | 52.8 [52.5..53.0] | 6.82 [6.80..6.86] | 34.6 [34.3..34.8] | 8 224 | 1 334 | 6 950 | 205 | 7 312 | 1 422 | 897 |
| 3 | 39.1 [37.4..44.8] | 9.22 [8.03..9.62] | 28.3 [27.4..35.0] | 11 971 | 1 812 | 8 539 | 202 | 5 497 | 1 277 | 949 |
| 4 | 39.6 [39.2..40.9] | 9.09 [8.81..9.18] | 23.3 [23.3..24.0] | 14 762 | 2 126 | 12 618 | 202 | 5 740 | 1 340 | 1 329 |
| 6 | 30.6 [30.5..34.1] | 11.78 [10.55..11.79] | 30.0 [29.8..33.5] | 21 235 | 3 257 | 17 850 | 200 | 6 353 | 1 322 | 2 120 |

* **[confirmed] The growth of the `fetching` phase is the per-job base-rootfs
  copy (and the directory-size walk that precedes it).** Copy 6.2 → 17.9 s
  (×2.9), walk 1.0 → 3.3 s (×3.3); download, extraction, `mkfs/losetup/mount`,
  `npm ci` and build are flat in W (install shows 5.5–7.9 s with no trend).
* Reproduced in isolation (`scripts/perf/p1bCopyBench.ts`, same `fs.cp` options,
  2 reps per cell; per-copy median s, N concurrent copies):

| Execution model | N=1 | N=2 | N=3 | N=4 | N=6 | N=6 / N=1 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| N `fs.cp` in **one** Node process (what N worker loops do), default libuv pool | 7.8 | 6.9 | 8.4 | 10.9 | 16.1 | ×2.05 (×1.7–×2.6, see note) |
| same, `UV_THREADPOOL_SIZE=16` | 6.3 | 6.8 | 8.6 | 10.7 | 16.4 | ×2.58 |
| N `fs.cp`, one Node process **each** | 6.0 | 5.5 | 6.1 | 6.9 | 8.5 | ×1.42 |
| N coreutils `cp -a` (page-cache write-back not awaited) | 0.6 | 0.7 | 0.9 | 0.8 | 1.0 | ×1.77 |

Note: with only 2 repetitions per cell the single-process N = 1 cell is noisy
(rep 1: 9.5 s, rep 2: 6.1 s), so the ×2.05 ratio is the ratio of medians of
two very different values; against the faster repetition it is ×2.6, against the
slower ×1.7. The direction (single process scales worse than one process per
copy, ×1.42 with repetitions 7.9 / 9.3 s at N = 6) is robust; the exact factor
is not.

* **[confirmed] In the single-process model the Node main thread reaches
  ≈ 1.0 core from N = 3** (0.98–1.00 cores; total process 1.8–1.9 cores) while the
  host is only 25–27 % busy; a 4× larger libuv thread pool does not help; one
  process per copy scales much better. So the contention is the **JavaScript
  event-loop / per-file operation overhead of `fs.cp` in one process**, not the
  thread pool and not GitHub or the loop device.
* **[observed]** Disk utilization reaches 90–100 % and write bursts of
  1.0–1.6 GB/s during the pipeline at W ≥ 3 (2 GB of copies at W = 6); average
  utilization inside the allocate windows is only 20–40 %. The share of the
  slow-down due to the disk versus the event loop is **[unknown]**. Coreutils
  `cp -a` is ~10× faster at N = 1 partly because it does not wait for
  write-back; it is evidence of headroom, not a like-for-like comparison.
* **[observed]** `destroy` (after `ready`) rises 0.7 → 1.6–4.3 s at W = 6
  (umount + `rm -r` of the copied rootfs); it lengthens the worker's busy time
  but not the job's end-to-end latency.

### 4.1 Host CPU / I/O per segment (host-wide averages inside the segment windows, median of runs)

| W×R | segment | CPU % | iowait % | disk write MB/s | disk util % | net rx MB/s |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| 1×6 | allocate | 16 | 0.3 | 48 | 22 | 0 |
| 1×6 | install | 16 | 0.1 | 0.3 | 0.5 | 4.1 |
| 6×6 | allocate | 25 | 0.5 | 108 | 33 | 0 |
| 6×6 | fetch | 26 | 9.1 | 24 | 38 | 0.08 |
| 6×6 | install | 70 | 0.6 | 1.7 | 3.5 | 22.7 |
| 6×6 | build | 62 | 0.7 | 9 | 4.3 | 0 |
| 6×6 | destroy | 32 | 11.5 | 228 | 56 | 0 |

At W = 6 only the install/build windows are CPU-heavy (62–70 % of 8 vCPUs);
allocation is bound by something other than aggregate CPU.

## 5. Reading the comparison correctly

1. **Wave quantization.** With R = 6, W = 3 and W = 4 both need 2 rounds
   (⌈6/W⌉ = 2), W = 6 needs 1, W = 1 needs 6. Per-round time grows with W
   (16.7 s at W = 1, 17.6, 19.5, 19.8, 30.6 s at W = 6), so makespan and jobs/min
   are step functions of W; W = 3 ≈ W = 4 is a quantization artifact, not a plateau.
2. **Median latency vs makespan.** For a burst of 6 the lowest median
   end-to-end latency is at **W = 4 (23.3 s)**, the lowest makespan/highest
   throughput at **W = 6 (30.6 s, 11.8 jobs/min)**, and the shipped W = 1 gives
   58.5 s median / 100.5 s makespan. These are **different** objectives.
3. **Order / position effect [observed].** The first condition after a 3-minute
   rest was the slowest of its W in 3 of 3 runs (W1 110.0 vs 100.3 s, W3 44.8 vs
   37.4–39.1 s, W6 34.1 vs 30.5 s). A cold page cache or a cold host after rest
   is a hypothesis **[unknown]**; it widens the reported ranges.
4. **Network variation.** codeload total 0.19–0.27 s and registry 0.040–0.053 s
   per probe, one 0.438 s registry outlier; the `fetch` segment stayed
   0.18–0.27 s. Network variance did not explain any W trend.

## 6. Cold / warm cache and duplicate requests

* **Cold (all benchmark conditions):** `DELETE FROM peephole_preview_artifacts`
  before every wave, distinct idempotency key and requester per request, so
  every request misses the cache and runs the full pipeline. This is an
  **artificial capacity-exploration condition**; it also uses W > 1, which is
  not the shipped default.
* **Warm:** a request whose build-cache key (plan + runnerVersion) is cached is
  answered `ready` at admission with no queueing: 4.6 / 5.6 / 18.9 ms (P1A,
  n = 20, in-process, no HTTP).
* **Duplicate-request policy probe (product behaviour today) [confirmed, 1 run]:**
  same idempotency key twice → the **same job**, `created: false`; three
  simultaneous requests for the same plan with different keys while the cache is
  empty → **three distinct jobs, all `miss`, all executed** (no in-flight
  de-duplication); a request after the first job is `ready` → `hit`. A real user
  repeating a commit therefore pays the pipeline once per cache TTL (1 h) per
  commit, but a burst of simultaneous *first* requests for one commit is not
  coalesced.
* **[unknown, code-reading hypothesis, not reproduced]** `ArchiveByteStore` is
  keyed by commit and `cleanup` deletes by commit, so concurrent jobs for the
  *same* commit could in principle delete bytes another job has fetched but not
  yet extracted. No failure was seen in more than 150 jobs.

## 7. Instrumentation overhead

Stock vs instrumented, same condition, n = 3 each: R = 6 / W = 3 makespan
38.6 s vs 39.1 s (+1 %; the instrumented maximum 44.8 s is the first-position
run); R = 1 end-to-end 18.6 s vs 17.8 s (−4 %). Run-to-run spread is 3–10 %, so
**no overhead is detectable beyond noise** at this sample size **[observed]**.
Harness CPU (per-thread sampling, `pgrep`, `/proc` reads every 250 ms–1 s) was
not isolated.

## 8. Incident: a mount captured by another service's mount namespace

During the first R = 1 baseline run the instrumented job's cleanup reported
`Sandbox cleanup was incomplete; owned resources were preserved for
reconciliation` and left one loop device and one 1.3 GB bundle. **[confirmed]**
Evidence: `wsl-pro.service` (Ubuntu Pro bridge, crash-looping with "could not
connect to Windows Agent") was restarted by systemd in the same second the
job's workspace was mounted (00:38:29); the new process's mount namespace
contained that workspace mount and the nsfs `null-netns` mount; the product's
`umount` succeeded in the main namespace but the verification after
`losetup --detach` still saw the loop device (autoclear pending); stopping that
service released the loop immediately. The product behaved conservatively and
did not lose or free anything incorrectly. **[unknown]** why the unmount did not
propagate into that namespace, and whether the reconciler (default max age
30 min) can recover such a case while the namespace holder lives. Any systemd
host that (re)starts a unit with its own mount namespace while a workspace is
mounted may be exposed. Mitigation used here: `wsl-pro.service` was stopped for
the remaining runs (reversible; it returns after a VM restart); no residue
occurred in the 120+ following jobs.

## 9. Feasibility of a 2 vCPU / 2·4·8 GB environment (not executed beyond probes)

* **CPU = 2:** `taskset -c 0,1` on the harness is inherited by the runsc/sentry
  processes (observed `Cpus_allowed_list = 0-1` on sandbox processes). A probe
  run completed with R = 1: 15.4–17.0 s and W = 2 × R = 2: 14.0–17.2 s, i.e.
  comparable to the unrestricted host at that load **[observed, n = 2 each]**.
  Larger W under 2 CPUs was not run.
* **Memory cap is not enforceable per experiment:** sandboxes are placed in a
  root-level cgroup named after the container (`/cgprobe`) even when the
  launcher is inside an experiment cgroup (`/p1b-exp`, `memory.max` 2 G): a
  parent cgroup cannot bound them **[confirmed]**. Each sandbox has its own
  1 GiB limit, so W sandboxes can use up to W GiB outside any experiment
  cgroup. A 2 GB environment can therefore be approximated only by (a) the
  existing MemAvailable guard (stop at 1.5 GB free) combined with a small W, or
  (b) a separate VM/WSL instance with its own limits, which needs a
  `.wslconfig` change or another hypervisor and was not done.
* The existing guards are **not** bypassed or relaxed for any such experiment.

## 10. What is established and what is not

* **[confirmed]** The `fetching`-phase growth is the base-rootfs copy and the
  preceding directory walk in `GVisorSandboxProvisioner.allocate`, executed
  inside the single Node process; it is **not** GitHub download, loop/mkfs/mount
  or sandbox boot.
* **[confirmed in isolation]** In one Node process the copy becomes
  main-thread-bound (~1 core) from 3 concurrent copies; more libuv threads do
  not help; separate processes scale better.
* **[observed]** The disk reaches 90–100 % utilization in bursts at W ≥ 3; its
  share is not separated from the event-loop cost.
* **[unknown]** The cause of the first-position slowdown; whether the effect
  holds on a 2 vCPU / 2 GB cloud host; per-sandbox real memory.

## 11. Optimization candidates (not implemented; to be evaluated in P2 with the
same harness)

1. Avoid copying the whole base rootfs per job (e.g. keep the rootfs read-only
   and bind/overlay it, or a prepared per-job template/clone) — removes ~6 s and
   ~350 MB of writes per job; needs a security review of the read-only/overlay
   contract.
2. Replace the `directoryLogicalBytes` walk with a cached, rootfs-version-keyed
   size (the base rootfs is immutable between rebuilds).
3. If a copy remains, perform it outside the event loop (child process / native
   copy) so workers do not serialize on one JS thread.
4. Run `destroy` without holding the worker slot (after marking `ready`).
5. Decide the target objective first (median latency, makespan, or throughput
   per core) and the worker count default from a 2 vCPU capacity curve.

## 12. Addendum (P1C final verification, 2026-12-29)

* **Reconciliation:** every number of the R = 6 table (80 cells: median, min, max
  of makespan, jobs/min, median end-to-end, and the medians of allocate, walk,
  copy, fetch, install, build, destroy) was recomputed from the raw events by
  script and matched the table with **0 mismatches**; four transcription errors
  in earlier drafts of this document (W3 build/destroy, W6 fetch, rest times)
  had been corrected before. Sample sizes: 3 independent runs x 6 conditions x 6
  jobs = **108 pipeline jobs, 0 failed, every condition's residue clean**;
  the R = 1 baseline ran 6 jobs (3 stock, 3 instrumented) and the policy probe 3
  jobs.
* **Node main thread in the real pipeline [observed]:** the per-condition peak
  of the Node main-thread CPU (250 ms samples) was 0.76-0.92 cores at W = 1 and
  1.00-1.08 cores at every W >= 2 (all 12 conditions). This is consistent with
  the isolated reproduction (saturation of one core) but is a peak, not an
  average over the allocate windows.
* **Harness defects found and fixed after P1B (no re-run of the experiments):**
  (a) per-segment Node CPU columns were aggregated as NaN (fields sampled but not
  aggregated); (b) the sandbox-memory probe matched no cgroup (container ids are
  `<job UUID>-<8 hex>`), so it reported 0; (c) timer catch-up callbacks after a
  blocked event loop produced impossible per-thread rates (> 1 core) and are now
  dropped (< 100 ms); (d) a deterministic sha256 digest of the published
  artifact tree is now recorded per job. Validated with three tiny runs
  (8 jobs: 1 stock, 7 instrumented): the digest was identical for all of them
  (`ba93e0c3daf55efe6a8a917c1f479536221758f4910649e3b755cc81d5644b0a`), the Node
  main thread stayed <= 0.92 cores, and the first direct sandbox-memory
  measurements were 422 MB and 562 MB of peak **total** for 2 concurrent sandboxes
  (about 0.21-0.28 GB each; 2 runs, 4 sandboxes), in line with the P1A estimate
  of 0.17 GB derived from MemAvailable. These three validation runs are not part
  of any baseline number.
* Because of (a)-(c) the P1B tables that came from the old harness contain **no**
  per-segment Node CPU and **no** sandbox memory; the statements about them in
  sections 4 and 9 rely on the isolated reproduction and the cgroup probe only.
