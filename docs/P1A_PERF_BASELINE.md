# P1A — Backend performance baseline: investigation, harness design, pilot

Status: **pilot only**. Nothing here changes product behaviour or concurrency
policy. Local (WSL2 on a desktop CPU) numbers must never be read as cloud
production performance.

## 1. Backend architecture (as implemented at `98cab83`)

| Layer | What the code does | Where |
| --- | --- | --- |
| API server | Node HTTP server, loopback-only, 16 KiB body cap, per-request timeout; creates jobs through `PreviewControlPlane` / `FullStackPreviewControlPlane` | `services/preview-api/nodeHttpServer.ts`, `services/production/server.ts` |
| Admission | Idempotency key (16–128 printable chars) + request fingerprint; build cache lookup; PostgreSQL fixed-window quota (defaults **10/min per user, 30/min per IP, 5/min per user×repository**) | `controlPlane.ts`, `postgres/quota.ts` |
| Queue | PostgreSQL table `peephole_preview_queue`; `FOR UPDATE SKIP LOCKED` lease; lease **210 s**; poll **1 s**; retry delay **5 s**; **`maxAttempts = 3`** | `postgres/queue.ts`, `workerLoop.ts` |
| Static worker | One `PreviewWorkerLoop` leases and runs **one** job at a time; pipeline = fetch archive (codeload) → `npm ci` (network sandbox) → `npm run build` (no network) → resolve output → publish | `preview-worker/worker.ts`, `composeProductionWorker.ts` |
| Backend (full-stack) | Separate `BackendRuntimeWorkerLoop` and `FullStackPreviewWorkerLoop`, each started **once** (hard-coded 1) | `services/production/server.ts` |
| Sandbox | gVisor `runsc`, non-root uid/gid 65534, read-only rootfs, loop-backed ext4 workspace (default 1 GiB hard cap), veth+NAT for install, `network: none` for build; **1 CPU, 1 GiB, 128 PIDs** per sandbox; total job timeout 180 s, build timeout 120 s | `core/runner/runnerLimits.ts`, `gvisor/*` |
| Cache / dedup | Build cache key = hash(plan, runnerVersion) → `peephole_preview_artifacts` (artifact TTL 1 h); idempotent create; cache hit returns `ready` without queueing | `controlPlane.ts`, `postgres/artifactCache.ts` |
| Quotas / limits | Per-requester active limit **1** for backend runtimes and for full-stack previews (`maxActive…PerRequester ?? 1`); tenant DB roles `CONNECTION LIMIT 3` | `backend-runtime-api/controlPlane.ts`, `fullstack-preview-api/controlPlane.ts`, `docs/TEMPORARY_DATABASES.md` |
| Reclamation | Orphan reaper (default max age 30 min), network orphan reaper, maintenance every 60 s, startup reconciliation | `services/production/config.ts`, `server.ts` |

## 2. Where the concurrency limits actually come from

There is **no** hard-coded "3 concurrent jobs" limit. The values are:

| Limit | Value | Kind |
| --- | --- | --- |
| Static worker loops (`PEEPHOLE_WORKER_CONCURRENCY`) | default **1**, accepted range **1–16** | configuration (env), validated in `readProductionConfig` |
| Backend runtime loop | **1** | hard-coded in `server.ts` (not configurable) |
| Full-stack orchestration loop | **1** | hard-coded in `server.ts` |
| Active backend runtimes / full-stack previews per requester | **1** | constructor default (code), per job type |
| Queue `maxAttempts` | **3** | retry limit, **not** a concurrency limit |
| Tenant database role connection limit | **3** | PostgreSQL role setting |
| GitHub gateway upstream semaphore | 8 | gateway, unrelated to jobs |

The static default of 1 was set from the then-deployment target (2 vCPU / 2 GB:
one sandbox with a 1 CPU / 1 GiB quota can consume most of it) — a
**capacity-derived configuration default**, not a physical or protocol limit.
Raising it requires re-validating the disk budget
(`docs/SANDBOX_DISK_SECURITY.md`) and memory headroom.

## 3. Production host specification: conflicting records

Records found in the repository (the former production host is not reachable
and was not accessed; the AWS investigation evidence contains no instance spec):

| Record | Statement | Time context |
| --- | --- | --- |
| `services/production/config.ts`, `docs/IMPLEMENTATION_CHECKLIST.md` | deployment target **2 vCPU / 2 GB** | original design |
| `docs/TEMPORARY_DATABASES.md` (M11-A3 audit) | 2 vCPU (1 core × 2 threads), **~1.9 GiB**, no swap | measured audit, historical baseline |
| `docs/TEMPORARY_DATABASES.md`, `docs/DECISIONS.md`, `docs/PRODUCTION_SMOKE.md` | upsized to **`m7i-flex.large`**: 2 vCPU, **~7.6 GiB**, no swap | before M11-E activation |
| `docs/DECISIONS.md` ("1 vCPU") | per-**sandbox** CPU limit, not a host spec | not a host record |

These are sequential, not necessarily contradictory (upsize after audit), but
the code comments are stale and **the host actually serving any given release
cannot be confirmed** from preserved evidence. Do not quote either as "the
production spec" without an independent source.

## 4. Local experiment environment (recorded 2026-12-28)

Windows host: 8-core / 8-thread desktop CPU (3.0 GHz base), 23.9 GB RAM, balanced
power plan, ACPI thermal zone reads a constant 27.9 °C (**not trustworthy as a
CPU temperature**). WSL2 (`.wslconfig`: memory 10 GB, swap 4 GB; default
processors = 8): kernel 6.18.58.1, cgroup v2 (cpu, memory, pids, io), 1 TB
virtual ext4 disk backed by a 5.3 GB VHDX on C: (117 GB free), `runsc
release-20261228.0`, Node 24.20.0, PostgreSQL 18.7. Versus the cloud records
above the local machine has **4× the vCPUs and 1.3–5× the RAM, a different CPU
generation, a virtualized (nested) disk and a shared desktop** — results are
not comparable with any cloud figure.

## 5. Measurement harness design

* **Fixture:** `PRODUCTION_SMOKE_REPOSITORY` pinned to commit
  `4a2c3b78e15d90865ed565c3d38c4045b5a5235f` (small Vite + React app, `npm ci`
  → `npm run build`); backend pilot uses the pinned Express fixture commit
  `eae411a288b212201933cebb206126dd5bb0d93e` through the repository's own real
  gVisor backend test.
* **Composition (`scripts/perf/p1aPilot.ts`):** the production classes —
  `composePostgresControlPlane` (real PostgreSQL queue/store/quota/cache),
  `composeProductionWorker` (real gVisor, veth/NAT, loop-backed disk manager) and
  *W* `PreviewWorkerLoop` instances — on a dedicated test database and
  test-owned directories. **Not covered:** the HTTP API server, OAuth, routing
  and the backend/full-stack loops (no API latency is measured; admission is
  timed in-process).
* **Concurrent requests (R) vs running jobs (W):** a step submits R requests at
  once; at most W loops run jobs. Policy-faithful steps use W = 1 (the shipped
  default); capacity steps use W = R. The harness sets W itself and changes no
  product setting or default.
* **Cold / warm:** *cold* = artifact cache emptied before each wave, so every job
  runs the full pipeline (fresh sandbox, `npm ci` from the registry). *warm* =
  cache-hit admission (20 sequential creates after one seed job). Package/archive
  caches inside the sandbox do not persist, so "warm" is a control-plane notion only.
* **Phases:** first-seen job status at 200 ms polling (resolution ±0.2 s). The
  `fetching` phase covers archive fetch **and** sandbox allocation; they are not
  separable without product instrumentation.
* **Guards (hard stops, checked every second):** MemAvailable < 1500 MB, swap used
  > 1024 MB, memory PSI avg10 > 20, CPU PSI avg10 > 95, PostgreSQL probe > 2 s or
  3 consecutive failures, host temperature > 85 °C, CPU clock < 0.6 × max, any
  failed job or any post-step residue (stops escalation), per-step 600 s cap,
  and a pre-step check that W × 1 GiB + 2 GiB < MemAvailable.
  Thermal inputs were **weak** (ACPI zone constant 27.9 °C, `CurrentClockSpeed`
  constant 3000 MHz), so thermal/cooling safety is *not* actually verified.
* **Before/after:** residue snapshot (containers, runsc processes, loops, mounts,
  links, netns, iptables rules, bundles, leases, queue rows) before the run and
  after every step; the whole run is one WSL session with a same-session
  host-state diff.

## 6. Pilot results (single run, 2026-12-28, local WSL2; NOT production)

Static pipeline, cold, 42 jobs, **0 failures, no guard tripped**. Latencies are
min / median / max in seconds. Samples are 3–12 per step, so no p95/p99 is
reported — they would be meaningless.

| Step (W running × R requests × waves) | jobs | queue wait | execution | end-to-end | jobs/min |
| --- | ---: | --- | --- | --- | ---: |
| W1 × R1 × 3 | 3 | 0.6 / 0.7 / 1.0 | 15.7 / 16.0 / 17.1 | 16.7 / 16.7 / 17.8 | 3.5 |
| W1 × R3 × 1 | 3 | 3.1 / 19.3 / 35.0 | 14.9 / 15.4 / 17.4 | 18.5 / 34.2 / 52.3 | 3.4 |
| W1 × R6 × 1 | 6 | 1.0 / 44.6 / 88.0 | 14.6 / 16.4 / 18.0 | 19.0 / 61.4 / 103.3 | 3.5 |
| W2 × R2 × 2 | 4 | 0.8 / 0.9 / 1.0 | 15.6 / 16.4 / 17.0 | 16.6 / 17.3 / 17.8 | 6.9 |
| W3 × R3 × 2 | 6 | 0.6 / 1.1 / 1.3 | 17.9 / 19.4 / 20.5 | 19.2 / 20.3 / 21.7 | 8.8 |
| W4 × R4 × 2 | 8 | 0.7 / 1.0 / 1.5 | 20.1 / 21.3 / 22.6 | 21.1 / 22.3 / 24.2 | 10.5 |
| W6 × R6 × 2 | 12 | 0.4 / 1.0 / 2.0 | 31.3 / 33.3 / 34.8 | 32.4 / 34.2 / 36.4 | 10.3 |

Host resources per step (WSL, 8 vCPU / 10 GB): CPU busy avg 14–37 % (peak 76 % at
W6), MemAvailable minimum 9.07 → 8.30 GB (≈ 0.2 GB real use per sandbox vs the
1 GiB limit), swap 0, memory PSI 0, CPU PSI avg10 up to 38, I/O PSI up to 9.5,
load1 up to 5.97, host PIDs up to 128, runsc-related processes ≈ 10 per
sandbox, PostgreSQL probe ≤ 78 ms. Warm (cache-hit) admission: 4.6 / 5.6 / 18.9
ms (n = 20, in-process, excludes HTTP). Backend (full-stack) fixture, concurrency
1 by policy, 3 runs: 22.9–26.2 s wall (test body 22.2–23.2 s), CPU avg 13 %,
peak 21 %, readiness `ready`, health/hello OK, egress to internet/metadata/RFC1918
denied.

Observations (hypotheses, not conclusions):

1. With the shipped W = 1, throughput is flat (~3.5 jobs/min) and end-to-end
   latency grows linearly with queued requests (R = 6 → median 61 s, max 103 s);
   the cost is queueing, not slower jobs.
2. Throughput scales to W = 4 (10.5 jobs/min) and does not improve at W = 6
   (10.3) while per-job execution grows from 16 s to 33 s: saturation between 4
   and 6 on this machine.
3. The growth is in the `fetching` phase (archive fetch + sandbox allocation):
   7.8 s (W1) → 8.2 / 10.6 / 13.5 / 23.9 s (W2/3/4/6), while `npm ci` stays
   ≈ 6.2–7 s and build ≈ 1.4 s. CPU was not saturated (avg 37 %), so the
   contended resource is unidentified (loop-image creation / mkfs / disk I/O /
   codeload download are candidates).
4. Queue wait of the first job is ≈ 0.7 s, i.e. the 1 s worker poll interval.
5. Every pilot run left one runsc `null-netns` mount per state root until a
   labelled manual `umount` (see FOLLOWUPS F-4); all other resources returned
   to the pre-run state.

## 7. Limits of these numbers

Single run, tiny samples, one small fixture, network (npm registry, codeload)
and a shared desktop included, no HTTP/API layer, no failure injection, no
long-duration or memory-pressure test, thermal monitoring unverified. The local
host has 4× the vCPUs and 1.3–5× the RAM of the recorded cloud hosts; **no
statement about cloud production performance follows from this document.**

## 8. Proposed P1 main experiment (not executed)

1. Repeat each step ≥ 10 times on separate days/times; report median, IQR and
   min/max, and p95 only where n ≥ 30 per cell.
2. Add instrumentation outside product code (wrapper timing around the
   provisioner / fetcher / installer) to split `fetching` into archive download,
   image allocation, mkfs/mount and extraction; add `blktrace`/`iostat` and
   `perf`-free CPU-per-cgroup accounting to find the contended resource at W ≥ 4.
3. Constrain the VM to the production-like shape (`processors=2`,
   `memory=2–8 GB` via a separate WSL config — **requires approval**, do not
   edit `.wslconfig` otherwise) and re-run W = 1, 2, 3 to obtain a comparable
   capacity curve; only then reason about the production default of 1.
4. Full-stack: W = 1 baseline with N = 10 repetitions and the backend + static
   loops running together (the real production mix), plus tenant-database
   variants.
5. Failure/stress: memory-limit and timeout behaviour, queue lease expiry and
   retry (`maxAttempts = 3`), cache-hit storms, API HTTP layer latency with a
   fake identity provider, 1–2 h soak at the best-known W with the same stop
   criteria.
6. Decide success criteria (e.g. p95 end-to-end ≤ X s at R requests, zero
   residue, zero failed jobs) **before** any optimization work.
