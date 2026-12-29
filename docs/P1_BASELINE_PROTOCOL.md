# P1 performance baseline — accepted values and the P2 comparison protocol

Status: **baseline accepted for before/after comparison on the same local
host**. It is **not** a statement about cloud production performance, 2 vCPU /
2 GB hosts, the HTTP API layer, or long-running behaviour.
Sources: `docs/P1A_PERF_BASELINE.md` (architecture, pilot), `docs/P1B_BOTTLENECK_ANALYSIS.md`
(isolation, comparison, errata, addendum), harness in `scripts/perf/`.
Raw measurement logs and checksums are kept outside the repository (private
evidence folders P1A / P1B).

## 1. Environment fingerprint (record and compare before every P2 run)

| Item | Baseline value |
| --- | --- |
| Host | local desktop, 8 cores / 8 threads @ 3.0 GHz, 24 GB RAM, WSL2 limited to 8 vCPU / 10 GB / 4 GB swap |
| Kernel | `6.18.58.1-microsoft-standard-WSL2`, cgroup v2 |
| gVisor | `runsc release-20261228.0`, sha256 `d1395e32…2b34` (full value in the P1 evidence) |
| Node (host / rootfs) | v24.20.0 / v24.20.0 (rootfs node sha256 `89af8424…bae7`, bootstrap `3b69f061…a539`) |
| Base rootfs | 346 MB, 11 792 entries (official `build-base-rootfs.sh`) |
| PostgreSQL | 18.7 (PGDG), dedicated test cluster, localhost, SCRAM |
| Static fixture | `The-peephole/peephole-fixture-vite-react` @ `4a2c3b78e15d90865ed565c3d38c4045b5a5235f`, plan `npm ci` → `npm run build` → `dist` |
| Reference artifact digest | `ba93e0c3daf55efe6a8a917c1f479536221758f4910649e3b755cc81d5644b0a` (identical for all 8 jobs of the three validation runs: 1 stock, 7 instrumented) |
| Product code | `98cab83` (v0.3.1); worker concurrency and every product setting unchanged |

Pre-conditions (the harness enforces the first four; the others are recorded or must be checked by the operator): no Docker/containerd/podman process;
no foreign iptables rules; no production-marker path (`/run/peephole`,
`/var/run/peephole`); `wsl-pro.service` **stopped** for the duration (it restarts
in a loop on this host and its new mount namespace once captured a sandbox
mount, see P1B §8) and started again afterwards; load1 ≤ 0.8 before each
condition (the harness waits ≤ 90 s, then proceeds and records the load); Windows free RAM > 8 GB (operator check, not enforced); `ip_forward` is
set to 1 only for the run and restored to its previous value; thermal inputs are
**not valid** on this machine, so every condition is a bounded burst (≤ 110 s)
followed by ≥ 20 s rest and the three runs are ≥ 3 min apart.

## 2. Accepted baseline (cold cache, R = 6 requests at once, 3 independent runs)

| W (running jobs) | makespan s median [min..max] | jobs/min | median end-to-end s | allocate ms | of which base-rootfs copy ms |
| ---: | --- | --- | --- | ---: | ---: |
| 1 (shipped default) | 100.5 [100.3..110.0] | 3.58 [3.27..3.59] | 58.5 [57.9..66.6] | 7 327 | 6 177 |
| 2 | 52.8 [52.5..53.0] | 6.82 [6.80..6.86] | 34.6 [34.3..34.8] | 8 224 | 6 950 |
| 3 | 39.1 [37.4..44.8] | 9.22 [8.03..9.62] | 28.3 [27.4..35.0] | 11 971 | 8 539 |
| 4 | 39.6 [39.2..40.9] | 9.09 [8.81..9.18] | 23.3 [23.3..24.0] | 14 762 | 12 618 |
| 6 | 30.6 [30.5..34.1] | 11.78 [10.55..11.79] | 30.0 [29.8..33.5] | 21 235 | 17 850 |

Single job (R = 1, 3 stock + 3 instrumented runs): end-to-end 16.5–20.8 s
(stock median 18.6 s, instrumented 17.8 s); allocate 7.4 s = directory walk
1.0 s + base-rootfs copy 6.3 s + loop/mkfs/mount 0.03 s; archive download 0.18 s;
`npm ci` 6.7 s; build 1.4 s; destroy after `ready` 0.7 s. gVisor sandbox
create + start: 31–38 ms. Warm (cache-hit) admission: 4.6–18.9 ms (in-process).

Relative noise of the baseline cells, (max − min) / median, n = 3:

| W | makespan | end-to-end median | allocate |
| ---: | ---: | ---: | ---: |
| 1 | 9.7 % | 14.9 % | 23 % |
| 2 | 0.9 % | 1.4 % | 20 % |
| 3 | 18.9 % | 26.9 % | 58 % |
| 4 | 4.3 % | 3.0 % | 0.9 % |
| 6 | 11.8 % | 12.3 % | 6.1 % |

Known bias: the first condition after a 3-minute rest was the slowest of its W
in 3 of 3 runs (W1 110.0, W3 44.8, W6 34.1 s); this inflates the W1, W3 and W6
ranges. **Do not remove it from the baseline; reproduce it** (section 4).

## 3. What is measured, per condition and per job

Throughput (jobs/min = requests ÷ makespan), queue wait, execution and end-to-end
latency, admission latency; segments `allocate` (walk / copy / mount derived from
the command timeline), `fetch`, `extract`, `install_total`, `build_total`,
`resolve`, `publish`, `destroy`, `worker_run`; every external command
(`fallocate`, `losetup`, `mkfs.ext4`, `mount`, `umount`, `runsc run`, `ip`,
`iptables`); host CPU / iowait / disk utilisation and write MB/s / network rx /
MemAvailable / swap / PSI (cpu, memory, io) / load / PostgreSQL probe latency;
Node main-thread and process CPU and busy threads; sandbox count and total
cgroup memory; failure rate and cache status; residue after every condition
(containers, runsc processes, loops, mounts, links, netns, iptables rules,
bundles, leases, queue rows); **published-artifact digest per job**; a codeload
and npm-registry probe before every condition (network drift record).

## 4. Protocol for a P2 before/after comparison

1. Same host, same fingerprint (section 1). If any item differs (runsc, Node,
   rootfs, kernel, WSL limits, fixture commit, harness commit) the baseline must
   be re-measured first.
2. **Drift check before the P2 runs:** R = 1 stock × 3 and W = 3 / R = 6 stock × 1
   on the **unchanged** product. Continue only if every value lies inside the
   baseline range of its cell; otherwise re-baseline.
3. Run the **same plans** (`P1B_PLAN`), each in a separate harness invocation
   with ≥ 3 min rest before it, with `P1B_REST_SECONDS=20`:
   - run 1: `instr:1:6,instr:2:6,instr:3:6,stock:3:6,instr:4:6,instr:6:6`
   - run 2: `instr:6:6,instr:4:6,stock:3:6,instr:3:6,instr:2:6,instr:1:6`
   - run 3: `instr:3:6,stock:3:6,instr:6:6,instr:1:6,instr:4:6,instr:2:6`
   - plus the R = 1 block `stock:1:1,instr:1:1` ×3 alternating, and the duplicate
     request policy probe once (`P1B_POLICY=1`).
   Matching the order reproduces the first-position effect on both sides.
4. Required environment of the harness: `P1B_PARENT` (test-owned directory),
   `P1B_ROOTFS`, `P1B_OUT`, `P1B_PG_ADMIN_URL` (never logged), `P1B_PLAN`; it runs
   as root on a dedicated host and refuses otherwise.
5. **Equivalence gate:** every ready job's `artifactDigest` must equal the
   reference digest (section 1); any difference, any failed job, any guard abort,
   or any residue after a condition invalidates the P2 result (it is reported,
   not averaged away).
6. **Decision rule:** a change is reported as an improvement only if (a) it holds
   in ≥ 3 independent runs, (b) the P2 median of the cell lies outside the
   baseline [min..max] of the same cell, and (c) the relative change is ≥ max(10 %,
   2 × the baseline relative noise of that cell). Smaller differences are
   "not distinguishable". Report median [min..max] and n; **no p95/p99 below
   n = 30 per cell**.
7. Primary metric for an allocate-phase optimisation: `allocate` (and its walk /
   copy parts) at W = 1…6, then makespan and median end-to-end at R = 6; also
   report `destroy`, host disk write volume and Node main-thread CPU, because
   moving work elsewhere must not hide a regression.
8. Safety guards are unchanged (MemAvailable ≥ 1.5 GB, swap ≤ 1 GB, memory PSI ≤
   20, CPU PSI ≤ 95, PostgreSQL probe ≤ 2 s, any failure or residue stops the
   plan, ≤ 300 s per condition) and are never relaxed for a lower-spec
   experiment. No long continuous load.
9. Cleanup: the harness never force-cleans. Test-owned leftovers (`null-netns`
   mount, run directory) are removed only by a separately logged manual
   exact-path step and are never counted as automatic reclamation; a restart
   must not be used as proof of cleanup.
10. Evidence: copy logs, scripts and analysis outputs to a new folder, record
    SHA-256 of every file, scan for passwords / URLs with credentials before any
    push, and never overwrite earlier evidence. Commits that will be pushed use
    the GitHub noreply identity (the repository is public).

## 5. Known limitations and open issues (not hidden by the baseline)

| # | Issue | Status |
| --- | --- | --- |
| 1 | Local host only: 4× the vCPUs and 1.3–5× the RAM of the recorded cloud hosts; nothing here predicts cloud performance | limitation |
| 2 | HTTP API, OAuth, routing, the backend/full-stack loops running **together** with static jobs, failure injection and soak tests are not covered | limitation |
| 3 | Thermal / clock monitoring is invalid on this host (constant ACPI temperature and clock) | limitation |
| 4 | 2 vCPU / 2·4·8 GB cannot be enforced per experiment: sandboxes live in root-level cgroups outside any experiment cgroup; `taskset` can limit CPUs only | limitation |
| 5 | First-position slowdown after a rest, cause unknown | open |
| 6 | Contended resource inside the copy (event loop vs disk) not separated | open |
| 7 | Mount captured by another service's mount namespace leaves a loop device and a 1.3 GB bundle after the product's own verification; reconciler recovery unknown | open (product risk, observed once) |
| 8 | `null-netns` nsfs mount remains per runsc state root until a manual unmount (F-4) | open (known, bounded) |
| 9 | Same-commit concurrent jobs share a commit-keyed in-memory byte store that is deleted on cleanup (code-reading hypothesis, not reproduced in > 150 jobs) | unverified |
| 10 | Per-sandbox memory measured only in 2 tiny runs (4 sandboxes, 0.21–0.28 GB each) | weak evidence |
| 11 | On the host: PGDG apt source and PostgreSQL 18 packages, the stopped `18/pgtest` cluster, the stopped dedicated tenant cluster root with a disposable provisioner credential, the base rootfs parent | left in place on purpose |

## 6. Candidate P2 work (not started)

Remove or avoid the per-job full base-rootfs copy and the repeated directory
walk; take `destroy` out of the worker slot; if a copy remains, run it outside the
single event loop. Each candidate needs a security review of the read-only /
overlay contract and must pass the equivalence gate above.
