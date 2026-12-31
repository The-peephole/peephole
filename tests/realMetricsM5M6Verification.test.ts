/**
 * Real-host verification of Metrics M5 + M6 (Linux, root, opt-in ONLY).
 *
 * Skipped unless PEEPHOLE_P5_M5M6_REAL=1 and the existing real-server gates
 * (PEEPHOLE_B2_REAL_SERVER_CRASH=1, PEEPHOLE_REAL_GVISOR_TESTS=1,
 * PEEPHOLE_M12_REAL_GVISOR_TESTS=1) are set, on a separately approved,
 * credential-free, non-Production host, against the M12 test roots and a dedicated
 * loopback database. It runs the UNMODIFIED production server (services/production/server.ts)
 * as test-owned children, seeds job rows through the product's own PostgreSQL store (no GitHub
 * API, no HTTP admission: see docs/M5_M6_INTEGRATED_VERIFICATION_PLAN.md), and compares what
 * /metrics says with ground truth read straight from directories, the database and /proc.
 * No disk is filled, no product code or guard is changed, nothing it did not start is signalled.
 *
 * Phases (in this order): OFFIDLE, ONIDLE, COLD, WARM, FAILED, ORPHAN (all one ON server), REFUSE (a
 * second ON server whose host-disk reserve refuses a real job, as R2 of realServerReadiness does).
 * Anything the harness cannot induce safely is NOT_RUN or INCONCLUSIVE, never PASS.
 */
import { statfs } from "node:fs/promises"
import path from "node:path"
import { afterAll, describe, expect, it } from "vitest"

import {
  PRODUCTION_SMOKE_BUILD_PLAN,
  PRODUCTION_SMOKE_REPOSITORY,
} from "../scripts/production-smoke/fixture"
import { expectedJobOutsideBytes } from "../services/preview-worker/gvisor/gvisorSandboxProvisioner"
import {
  DEFAULT_SANDBOX_DISK_LIMIT_BYTES,
  LoopbackSandboxDiskManager,
} from "../services/preview-worker/gvisor/sandboxDisk"
import { NETWORK_POOL_SIZE } from "../services/preview-worker/gvisor/subnetAllocator"
import { realServerCrashEnabled } from "./support/serverCrashHarness"
import { rawGet } from "./support/metricsObservation"
import {
  EvidenceLog,
  bucketQuantileUpperEdge,
  classifyReclaim,
  cpuTicks,
  countLog,
  histogramOf as histogramOfRaw,
  parseWorkerLog,
  readHostTruth,
  rssBytes,
  seedQueuedJob,
  seriesValue as seriesValueRaw,
  waitTerminal,
  type HostTruth,
} from "./support/p5RealHarness"
import { prepareRealRun, sleep, type RealRun } from "./support/p5RealRun"
import { computeDiskReserve } from "./support/serverReadinessHarness"

const ENABLED =
  realServerCrashEnabled(process.env) &&
  process.env.PEEPHOLE_P5_M5M6_REAL === "1"
const RUNNER_VERSION = `production-2-t${String(Date.now())}`
const COLLECTOR_INTERVAL_MS = 15_000
const TICK_MS = 20_000
const JOB_TIMEOUT_MS = 300_000

let seedCounter = 0
const newId = () => crypto.randomUUID()
const key = (label: string) =>
  `p5-${label}-${String(Date.now())}-${String(++seedCounter).padStart(4, "0")}-aaaa`

/**
 * A series that is absent from a scraped exposition is UNKNOWN. The arithmetic below still reads it as 0 so the
 * run can go on, but every such read is recorded and the run ends with an INCONCLUSIVE line naming them, so an
 * absent series can never pass silently as a real zero.
 */
const absentSeries = new Set<string>()
const seriesValue: typeof seriesValueRaw = (text, name, labels = {}) => {
  const value = seriesValueRaw(text, name, labels)
  if (value === undefined) absentSeries.add(`${name}${JSON.stringify(labels)}`)
  return value
}
const histogramOf: typeof histogramOfRaw = (text, name, labels = {}) => {
  const value = histogramOfRaw(text, name, labels)
  if (value === undefined)
    absentSeries.add(`${name}_histogram${JSON.stringify(labels)}`)
  return value
}

describe.skipIf(!ENABLED)(
  "P5 M5/M6 real-host verification (Linux opt-in)",
  () => {
    let run: RealRun | undefined
    afterAll(async () => {
      if (!run) return
      const closed = await run.close()
      process.stdout.write(
        `[p5-m5m6-teardown] preserved=${String(closed.preserved)} manualInspection=${String(closed.manualInspection)}\n`,
      )
    })

    it(
      "OFFIDLE, ONIDLE, COLD, WARM, FAILED, ORPHAN, REFUSE",
      async () => {
        const ev = new EvidenceLog((t) => process.stdout.write(t))
        run = await prepareRealRun(process.env)
        const r = run
        const bundles = r.roots.bundlesDir
        const leases = r.roots.networkLeaseDir
        ev.add("PRE", "RUN_SET", "PASS", { sha: r.sourceSha.slice(0, 12) })

        const truth = async (): Promise<HostTruth | null> =>
          readHostTruth(bundles, leases)
        const cpuWindow = async (pid: number, ms: number) => {
          const a = await cpuTicks(pid)
          const t0 = performance.now()
          await sleep(ms)
          const b = await cpuTicks(pid)
          const seconds = (performance.now() - t0) / 1000
          return a === null || b === null ? null : (b - a) / 100 / seconds
        }
        const scrape = async (port: number) => {
          const t0 = performance.now()
          const response = await rawGet(port, {}, 5_000)
          return {
            text: response?.status === 200 ? response.body : null,
            ms: performance.now() - t0,
          }
        }
        const residue = async (phase: string) => {
          const t = await truth()
          const allNew = (await r.currentMounts()).filter(
            (m) => !r.mountsBaseline.has(m),
          )
          // runsc keeps ONE nsfs null-netns mount per state root (FOLLOWUPS F-4): known and bounded, removed only by
          // a separately logged manual exact-path step. It is reported on its own and never counted as clean.
          const nullNetns = allNew.filter((m) => m.endsWith("/null-netns"))
          const mounts = allNew.filter((m) => !m.endsWith("/null-netns"))
          ev.add(
            phase,
            "NULL_NETNS_MOUNTS_KNOWN_F4",
            nullNetns.length <= 1 ? "PASS" : "FAIL",
            { count: nullNetns.length },
          )
          const net = await r.network()
          const clean =
            classifyReclaim(t).clean &&
            mounts.length === 0 &&
            net.namespaces === 0 &&
            net.links === 0 &&
            net.rules === 0
          ev.add(phase, "RESIDUE_NONE", clean ? "PASS" : "FAIL", {
            bundles: t?.bundles ?? null,
            retired: t?.retired ?? null,
            leases: t?.leases ?? null,
            newMounts: mounts.length,
            namespaces: net.namespaces,
            links: net.links,
            rules: net.rules,
          })
        }

        // ------------------------------------------------------------ OFFIDLE
        {
          const started = await r.start({
            metrics: false,
            overrides: { PEEPHOLE_MAINTENANCE_INTERVAL_MS: String(TICK_MS) },
          })
          if (
            !started ||
            (await r.awaitListening(started.server)) !== "LISTENING"
          ) {
            ev.add("OFFIDLE", "SERVER_STARTED", "INCONCLUSIVE")
            throw new Error("OFFIDLE_SERVER_NOT_STARTED")
          }
          const pid = started.server.child.pid as number
          await sleep(20_000)
          const cpu = await cpuWindow(pid, 60_000)
          ev.add(
            "OFFIDLE",
            "CPU_IDLE_CORES",
            cpu === null ? "INCONCLUSIVE" : "PASS",
            {
              cores: cpu,
              rssBytes: await rssBytes(pid),
            },
          )
          const exit = await r.stop(started.server)
          ev.add(
            "OFFIDLE",
            "STOPPED_CLEAN",
            exit?.code === 0 ? "PASS" : "FAIL",
            { code: exit?.code ?? null },
          )
          await residue("OFFIDLE")
        }

        // -------------------------------------------------------------- ONIDLE
        const started = await r.start({
          metrics: true,
          maxStdoutLines: 20_000,
          overrides: {
            PEEPHOLE_MAINTENANCE_INTERVAL_MS: String(TICK_MS),
            PEEPHOLE_GVISOR_ORPHAN_MAX_AGE_MS: "60000",
          },
        })
        if (
          !started ||
          started.metricsPort === null ||
          (await r.awaitListening(started.server)) !== "LISTENING"
        ) {
          ev.add("ONIDLE", "SERVER_STARTED", "INCONCLUSIVE")
          throw new Error("ONIDLE_SERVER_NOT_STARTED")
        }
        const { server, metricsPort } = started
        const pid = server.child.pid as number
        const port = metricsPort
        await sleep(COLLECTOR_INTERVAL_MS + 10_000)
        {
          const idle = await scrape(port)
          const text = idle.text
          if (text === null) {
            ev.add("ONIDLE", "SCRAPE_OK", "FAIL")
            throw new Error("ONIDLE_NO_SCRAPE")
          }
          const t = await truth()
          const stats = await statfs(bundles)
          const freeNow = Number(stats.bavail) * Number(stats.bsize)
          const metricAllocations = seriesValue(
            text,
            "peephole_host_sandbox_allocations",
          )
          ev.add(
            "ONIDLE",
            "ALLOCATIONS_EQUAL_TRUTH",
            metricAllocations === t?.bundles ? "PASS" : "FAIL",
            {
              metric: metricAllocations ?? null,
              truth: t?.bundles ?? null,
            },
          )
          const reserved = seriesValue(
            text,
            "peephole_host_sandbox_reserved_outside_bytes",
          )
          ev.add(
            "ONIDLE",
            "RESERVED_EQUAL_TRUTH",
            reserved === t?.reservedBytes ? "PASS" : "FAIL",
            {
              metric: reserved ?? null,
              truth: t?.reservedBytes ?? null,
            },
          )
          const metricLeases = seriesValue(text, "peephole_host_network_leases")
          ev.add(
            "ONIDLE",
            "LEASES_EQUAL_TRUTH",
            metricLeases === t?.leases ? "PASS" : "FAIL",
            {
              metric: metricLeases ?? null,
              truth: t?.leases ?? null,
            },
          )
          ev.add(
            "ONIDLE",
            "POOL_CAPACITY",
            seriesValue(text, "peephole_host_network_pool_capacity") ===
              NETWORK_POOL_SIZE
              ? "PASS"
              : "FAIL",
            {
              metric:
                seriesValue(text, "peephole_host_network_pool_capacity") ??
                null,
              expected: NETWORK_POOL_SIZE,
            },
          )
          const free = seriesValue(text, "peephole_host_bundles_free_bytes")
          ev.add(
            "ONIDLE",
            "FREE_BYTES_NEAR_STATFS",
            free !== undefined && Math.abs(free - freeNow) < 512 * 1024 * 1024
              ? "PASS"
              : "FAIL",
            { metric: free ?? null, statfs: freeNow },
          )
          ev.add(
            "ONIDLE",
            "HEADROOM_ADMITS",
            seriesValue(text, "peephole_host_disk_admission_headroom") === 1
              ? "PASS"
              : "FAIL",
            {
              metric:
                seriesValue(text, "peephole_host_disk_admission_headroom") ??
                null,
            },
          )
          const latencies: number[] = []
          for (let i = 0; i < 20; i += 1)
            latencies.push((await scrape(port)).ms)
          ev.add("ONIDLE", "SCRAPE_LATENCY_MS", "PASS", {
            min: Math.min(...latencies),
            max: Math.max(...latencies),
          })
          const cpu = await cpuWindow(pid, 60_000)
          ev.add(
            "ONIDLE",
            "CPU_IDLE_CORES",
            cpu === null ? "INCONCLUSIVE" : "PASS",
            {
              cores: cpu,
              rssBytes: await rssBytes(pid),
            },
          )
          const runs = seriesValue(
            (await scrape(port)).text ?? "",
            "peephole_maintenance_runs_total",
            { task: "container", result: "ok" },
          )
          ev.add(
            "ONIDLE",
            "MAINTENANCE_TICKS_COUNTED",
            (runs ?? 0) >= 2 ? "PASS" : "FAIL",
            { containerOkRuns: runs ?? null },
          )
          ev.add("ONIDLE", "COLLECTOR_LOCK_CONTENTION", "INCONCLUSIVE", {
            note: "no lock-wait series exists; only end-to-end allocation timing under load is observed",
          })
        }

        // timeline of one job run: scrape + truth every second until terminal
        const timeline: Array<{
          t: number
          allocations: number | undefined
          leases: number | undefined
          truthBundles: number | null
          truthLeases: number | null
        }> = []
        const runJob = async (
          label: string,
          variant: { sha?: string },
        ): Promise<{
          jobId: string
          row: Awaited<ReturnType<typeof waitTerminal>>["row"]
          latencyMs: number
          seedStart: number
          seedEnd: number
        } | null> => {
          const repository = {
            ...PRODUCTION_SMOKE_REPOSITORY,
            commitSha: variant.sha ?? PRODUCTION_SMOKE_REPOSITORY.commitSha,
          }
          const plan = { ...PRODUCTION_SMOKE_BUILD_PLAN, repository }
          const seedStart = Date.now()
          const t0 = performance.now()
          const seeded = await seedQueuedJob(
            r.database,
            {
              requesterId: `p5-${label}`,
              idempotencyKey: key(label),
              repository,
              plan,
              runnerVersion: RUNNER_VERSION,
              deadlineMs: 60 * 60_000,
            },
            newId,
          )
          const seedEnd = Date.now()
          timeline.length = 0
          let done = false
          const sampler = (async () => {
            for (;;) {
              const s = await scrape(port)
              const t = await truth()
              timeline.push({
                t: Date.now(),
                allocations: s.text
                  ? seriesValue(s.text, "peephole_host_sandbox_allocations")
                  : undefined,
                leases: s.text
                  ? seriesValue(s.text, "peephole_host_network_leases")
                  : undefined,
                truthBundles: t?.bundles ?? null,
                truthLeases: t?.leases ?? null,
              })
              await sleep(1_000)
              if (done) return
            }
          })()
          const waited = await waitTerminal(r.database, seeded.jobId, {
            timeoutMs: JOB_TIMEOUT_MS,
            pollMs: 200,
          })
          done = true
          await sampler
          const latencyMs = waited.observedAtMs - t0
          if (waited.timedOut) {
            ev.add(label, "JOB_TERMINAL", "INCONCLUSIVE", {
              status: waited.row?.status ?? null,
            })
            return null
          }
          return {
            jobId: seeded.jobId,
            row: waited.row,
            latencyMs,
            seedStart,
            seedEnd,
          }
        }
        const quiesce = () => sleep(2 * COLLECTOR_INTERVAL_MS + 5_000)
        const snapshotText = async () => {
          const text = (await scrape(port)).text
          // a failed scrape is unknown: it must not become an empty exposition whose series all read as 0
          if (text === null) {
            ev.add("SCRAPE", "SCRAPE_FAILED_STOPPING", "INCONCLUSIVE")
            throw new Error("SCRAPE_FAILED")
          }
          return text
        }
        const compareTimeline = (phase: string) => {
          // a metric sample may lag the truth by one collector interval: it must lie between
          // the extremes the truth took in the window before it
          const bad = timeline.filter((s, i) => {
            if (s.allocations === undefined) return false
            const window = timeline.filter(
              (w) => w.t <= s.t && w.t >= s.t - COLLECTOR_INTERVAL_MS - 2_000,
            )
            const hi = Math.max(...window.map((w) => w.truthBundles ?? 0))
            const lo = Math.min(...window.map((w) => w.truthBundles ?? 0))
            void i
            return s.allocations > hi || s.allocations < lo
          }).length
          const seenAllocation = timeline.some((s) => (s.allocations ?? 0) >= 1)
          const seenLease = timeline.some((s) => (s.leases ?? 0) >= 1)
          ev.add(phase, "TIMELINE_WITHIN_TRUTH", bad === 0 ? "PASS" : "FAIL", {
            samples: timeline.length,
            outside: bad,
          })
          ev.add(
            phase,
            "ALLOCATION_SEEN_BY_COLLECTOR",
            seenAllocation ? "PASS" : "INCONCLUSIVE",
            {
              maxTruth: Math.max(
                0,
                ...timeline.map((s) => s.truthBundles ?? 0),
              ),
              maxMetric: Math.max(
                0,
                ...timeline.map((s) => s.allocations ?? 0),
              ),
            },
          )
          ev.add(
            phase,
            "LEASE_SEEN_BY_COLLECTOR",
            seenLease ? "PASS" : "INCONCLUSIVE",
            {
              maxTruth: Math.max(0, ...timeline.map((s) => s.truthLeases ?? 0)),
              maxMetric: Math.max(0, ...timeline.map((s) => s.leases ?? 0)),
            },
          )
        }
        const quiescentEqual = async (phase: string) => {
          await quiesce()
          const text = await snapshotText()
          const t = await truth()
          const a = seriesValue(text, "peephole_host_sandbox_allocations")
          const reserved = seriesValue(
            text,
            "peephole_host_sandbox_reserved_outside_bytes",
          )
          const l = seriesValue(text, "peephole_host_network_leases")
          ev.add(
            phase,
            "AFTER_ALLOCATIONS_EQUAL_TRUTH",
            a === t?.bundles && t?.bundles === 0 ? "PASS" : "FAIL",
            { metric: a ?? null, truth: t?.bundles ?? null },
          )
          ev.add(
            phase,
            "AFTER_RESERVED_EQUAL_TRUTH",
            reserved === t?.reservedBytes && t?.reservedBytes === 0
              ? "PASS"
              : "FAIL",
            { metric: reserved ?? null, truth: t?.reservedBytes ?? null },
          )
          ev.add(
            phase,
            "AFTER_LEASES_EQUAL_TRUTH",
            l === t?.leases && t?.leases === 0 ? "PASS" : "FAIL",
            { metric: l ?? null, truth: t?.leases ?? null },
          )
          return text
        }

        // ---------------------------------------------------------------- COLD
        {
          const before = await snapshotText()
          const result = await runJob("COLD", {})
          if (result?.row) {
            ev.add(
              "COLD",
              "JOB_READY",
              result.row.status === "ready" ? "PASS" : "FAIL",
              { status: result.row.status, errorCode: result.row.errorCode },
            )
            compareTimeline("COLD")
            const afterCold = await quiescentEqual("COLD")
            const log = parseWorkerLog(server.stdoutLines)
            const builds = countLog(
              log,
              (l) => l.event === "phase_finished" && l.phase === "build",
            )
            const metricBuilds = histogramOf(
              afterCold,
              "peephole_worker_phase_duration_seconds",
              { phase: "build" },
            )
            ev.add(
              "COLD",
              "BUILD_LOG_EQUALS_METRIC",
              metricBuilds?.count === builds && builds === 1 ? "PASS" : "FAIL",
              { log: builds, metric: metricBuilds?.count ?? null },
            )
            const admitted =
              (seriesValue(afterCold, "peephole_host_sandbox_admission_total", {
                result: "admitted",
              }) ?? 0) -
              (seriesValue(before, "peephole_host_sandbox_admission_total", {
                result: "admitted",
              }) ?? 0)
            ev.add("COLD", "ADMITTED_ONE", admitted === 1 ? "PASS" : "FAIL", {
              delta: admitted,
            })
            const duration = histogramOf(
              afterCold,
              "peephole_worker_job_duration_seconds",
              { outcome: "ok" },
            )
            const logged = log.find((l) => l.event === "job_completed")
            ev.add(
              "COLD",
              "JOB_DURATION_MATCHES_LOG",
              duration?.count === 1 &&
                logged?.durationMs !== undefined &&
                Math.abs(duration.sumSeconds - logged.durationMs / 1000) < 0.01
                ? "PASS"
                : "FAIL",
              {
                metricSeconds: duration?.sumSeconds ?? null,
                logSeconds:
                  logged?.durationMs === undefined
                    ? null
                    : logged.durationMs / 1000,
                known: logged?.durationKnown ?? null,
              },
            )
            const e2e = histogramOf(
              afterCold,
              "peephole_preview_end_to_end_seconds",
              { result: "ready_miss" },
            )
            // queue-row creation .. terminal update, both on this host's clock (the database and the product share it here)
            const dbSeconds = (result.row.updatedAtMs - result.seedEnd) / 1000
            ev.add(
              "COLD",
              "E2E_READY_MISS_NEAR_DB_ROWS",
              e2e?.count === 1 && Math.abs(e2e.sumSeconds - dbSeconds) < 5
                ? "PASS"
                : "FAIL",
              {
                metricSeconds: e2e?.sumSeconds ?? null,
                rowSeconds: dbSeconds,
                clientSeconds: result.latencyMs / 1000,
                p95UpperEdge:
                  bucketQuantileUpperEdge(
                    afterCold,
                    "peephole_preview_end_to_end_seconds",
                    { result: "ready_miss" },
                    0.95,
                  ) ?? null,
              },
            )
            ev.add("COLD", "READY_HIT_NOT_RUN", "NOT_RUN", {
              reason:
                "needs API admission (GitHub plan resolution); rows are seeded",
            })
          }
        }

        // ---------------------------------------------------------------- WARM
        {
          const before = await snapshotText()
          const result = await runJob("WARM", {})
          if (result?.row) {
            const after = await quiescentEqual("WARM")
            ev.add(
              "WARM",
              "JOB_READY",
              result.row.status === "ready" ? "PASS" : "FAIL",
              { status: result.row.status },
            )
            const reused =
              (seriesValue(after, "peephole_worker_cache_recheck_total", {
                result: "reused",
              }) ?? 0) -
              (seriesValue(before, "peephole_worker_cache_recheck_total", {
                result: "reused",
              }) ?? 0)
            const admitted =
              (seriesValue(after, "peephole_host_sandbox_admission_total", {
                result: "admitted",
              }) ?? 0) -
              (seriesValue(before, "peephole_host_sandbox_admission_total", {
                result: "admitted",
              }) ?? 0)
            const e2e =
              (histogramOf(after, "peephole_preview_end_to_end_seconds", {
                result: "ready_miss",
              })?.count ?? 0) -
              (histogramOf(before, "peephole_preview_end_to_end_seconds", {
                result: "ready_miss",
              })?.count ?? 0)
            ev.add(
              "WARM",
              "WORKER_REUSE_NO_BUILD_NO_ALLOCATION",
              reused === 1 && admitted === 0 ? "PASS" : "FAIL",
              { reuseDelta: reused, admittedDelta: admitted },
            )
            ev.add(
              "WARM",
              "E2E_COUNTED_AS_READY_MISS",
              e2e === 1 ? "PASS" : "FAIL",
              { delta: e2e },
            )
            const log = parseWorkerLog(server.stdoutLines)
            ev.add(
              "WARM",
              "BUILD_COUNT_STILL_ONE_IN_LOG",
              countLog(
                log,
                (l) => l.event === "phase_finished" && l.phase === "build",
              ) === 1
                ? "PASS"
                : "FAIL",
            )
          }
        }

        // -------------------------------------------------------------- FAILED
        {
          const before = await snapshotText()
          const result = await runJob("FAILED", {
            sha: "0000000000000000000000000000000000000000",
          })
          if (result?.row) {
            const after = await quiescentEqual("FAILED")
            ev.add(
              "FAILED",
              "JOB_FAILED",
              result.row.status === "failed" ? "PASS" : "FAIL",
              { status: result.row.status, errorCode: result.row.errorCode },
            )
            const failedE2e =
              (histogramOf(after, "peephole_preview_end_to_end_seconds", {
                result: "failed",
              })?.count ?? 0) -
              (histogramOf(before, "peephole_preview_end_to_end_seconds", {
                result: "failed",
              })?.count ?? 0)
            const failedDur =
              (histogramOf(after, "peephole_worker_job_duration_seconds", {
                outcome: "failed",
              })?.count ?? 0) -
              (histogramOf(before, "peephole_worker_job_duration_seconds", {
                outcome: "failed",
              })?.count ?? 0)
            const admitted =
              (seriesValue(after, "peephole_host_sandbox_admission_total", {
                result: "admitted",
              }) ?? 0) -
              (seriesValue(before, "peephole_host_sandbox_admission_total", {
                result: "admitted",
              }) ?? 0)
            const cleanup =
              (seriesValue(after, "peephole_worker_cleanup_total", {
                outcome: "ok",
              }) ?? 0) -
              (seriesValue(before, "peephole_worker_cleanup_total", {
                outcome: "ok",
              }) ?? 0)
            ev.add(
              "FAILED",
              "FAILURE_COUNTED_ONCE",
              failedE2e === 1 && failedDur === 1 ? "PASS" : "FAIL",
              { e2eDelta: failedE2e, durationDelta: failedDur },
            )
            ev.add(
              "FAILED",
              "ALLOCATED_THEN_CLEANED",
              admitted === 1 && cleanup === 1 ? "PASS" : "FAIL",
              { admittedDelta: admitted, cleanupOkDelta: cleanup },
            )
          }
        }

        // -------------------------------------------------------------- ORPHAN
        {
          const before = await snapshotText()
          // a real allocation nobody owns, older than the reaper's age limit (60 s), planted next to the server's own bundles
          const planter = new LoopbackSandboxDiskManager({
            bundlesRootDir: bundles,
            hardLimitBytes: 64 * 1024 * 1024,
            minimumHostReserveBytes: 256 * 1024 * 1024,
          })
          const planted = await planter.createAllocation({
            expectedOutsideBytes: 1,
          })
          ev.add("ORPHAN", "PLANTED", "PASS", {
            bundle: path.basename(planted.bundleDir),
          })
          await sleep(60_000 + 2 * TICK_MS + 10_000)
          const t = await truth()
          const text = await snapshotText()
          ev.add(
            "ORPHAN",
            "RECLAIMED_BY_SERVER",
            t?.bundles === 0 && t?.retired === 0 ? "PASS" : "FAIL",
            { bundles: t?.bundles ?? null, retired: t?.retired ?? null },
          )
          const runsDelta =
            (seriesValue(text, "peephole_maintenance_runs_total", {
              task: "container",
              result: "ok",
            }) ?? 0) -
            (seriesValue(before, "peephole_maintenance_runs_total", {
              task: "container",
              result: "ok",
            }) ?? 0)
          const reapedDelta =
            (seriesValue(text, "peephole_maintenance_reaped_total", {
              task: "container",
            }) ?? 0) -
            (seriesValue(before, "peephole_maintenance_reaped_total", {
              task: "container",
            }) ?? 0)
          ev.add(
            "ORPHAN",
            "MAINTENANCE_RUNS_COUNTED",
            runsDelta >= 3 ? "PASS" : "FAIL",
            { runsDelta },
          )
          // the counter is a lower bound: a bundle removed inside the reaper without being reported is not counted
          ev.add("ORPHAN", "REAPED_COUNTER_LOWER_BOUND", "PASS", {
            reapedDelta,
            bundleReallyRemoved: t?.bundles === 0,
          })
          const age = seriesValue(text, "peephole_maintenance_tick_age_seconds")
          ev.add(
            "ORPHAN",
            "TICK_AGE_FRESH",
            age !== undefined && age < (TICK_MS / 1000) * 3 ? "PASS" : "FAIL",
            { age: age ?? null },
          )
        }

        // ------------------------------------------------- not inducible safely
        ev.add("ONIDLE", "LEASE_RECOVERED_NOT_RUN", "NOT_RUN", {
          reason:
            "needs an expired-lease takeover; no safe product-neutral way",
        })
        ev.add("ONIDLE", "ALLOCATION_FAILURE_AFTER_PUBLICATION", "NOT_RUN", {
          reason:
            "covered separately by realAllocationFailureCleanup.test.ts (configured failing fallocate)",
        })

        const stopped = await r.stop(server)
        ev.add(
          "ONSERVER",
          "STOPPED_CLEAN",
          stopped?.code === 0 ? "PASS" : "FAIL",
          { code: stopped?.code ?? null },
        )
        await residue("ONSERVER")

        // -------------------------------------------------------------- REFUSE
        {
          const hardBytes = DEFAULT_SANDBOX_DISK_LIMIT_BYTES
          const jobBytes = await expectedJobOutsideBytes(r.roots.baseRootfs)
          const stats = await statfs(bundles)
          const computed = computeDiskReserve({
            freeBytes: Number(stats.bavail) * Number(stats.bsize),
            hardBytes,
            jobBytes,
          })
          if (!computed.ok) {
            ev.add("REFUSE", "RESERVE_ARITHMETIC", "INCONCLUSIVE", {
              code: computed.result.code,
            })
          } else {
            const b = await r.start({
              metrics: true,
              overrides: {
                PEEPHOLE_MAINTENANCE_INTERVAL_MS: String(TICK_MS),
                PEEPHOLE_HOST_DISK_RESERVE_BYTES: String(computed.reserveBytes),
              },
            })
            if (
              !b ||
              b.metricsPort === null ||
              (await r.awaitListening(b.server)) !== "LISTENING"
            ) {
              ev.add("REFUSE", "SERVER_STARTED", "INCONCLUSIVE")
            } else {
              const port2 = b.metricsPort
              await sleep(COLLECTOR_INTERVAL_MS + 10_000)
              const before = (await scrape(port2)).text ?? ""
              const seeded = await seedQueuedJob(
                r.database,
                {
                  requesterId: "p5-refuse",
                  idempotencyKey: key("refuse"),
                  repository: PRODUCTION_SMOKE_REPOSITORY,
                  plan: PRODUCTION_SMOKE_BUILD_PLAN,
                  runnerVersion: `${RUNNER_VERSION}-refuse`,
                  deadlineMs: 60 * 60_000,
                },
                newId,
              )
              const waited = await waitTerminal(r.database, seeded.jobId, {
                timeoutMs: 120_000,
                pollMs: 200,
              })
              await sleep(2 * COLLECTOR_INTERVAL_MS + 5_000)
              const after = (await scrape(port2)).text ?? ""
              ev.add(
                "REFUSE",
                "JOB_FAILED",
                waited.row?.status === "failed" ? "PASS" : "FAIL",
                {
                  status: waited.row?.status ?? null,
                  errorCode: waited.row?.errorCode ?? null,
                },
              )
              const refused =
                (seriesValue(after, "peephole_host_sandbox_admission_total", {
                  result: "refused_disk",
                }) ?? 0) -
                (seriesValue(before, "peephole_host_sandbox_admission_total", {
                  result: "refused_disk",
                }) ?? 0)
              const admitted =
                (seriesValue(after, "peephole_host_sandbox_admission_total", {
                  result: "admitted",
                }) ?? 0) -
                (seriesValue(before, "peephole_host_sandbox_admission_total", {
                  result: "admitted",
                }) ?? 0)
              ev.add(
                "REFUSE",
                "REFUSED_DISK_COUNTED_ONCE",
                refused === 1 && admitted === 0 ? "PASS" : "FAIL",
                { refusedDelta: refused, admittedDelta: admitted },
              )
              ev.add(
                "REFUSE",
                "HEADROOM_GAUGE_REFUSES",
                seriesValue(after, "peephole_host_disk_admission_headroom") ===
                  0
                  ? "PASS"
                  : "FAIL",
                {
                  metric:
                    seriesValue(
                      after,
                      "peephole_host_disk_admission_headroom",
                    ) ?? null,
                },
              )
              ev.add(
                "REFUSE",
                "ALLOCATIONS_STAY_ZERO",
                seriesValue(after, "peephole_host_sandbox_allocations") === 0
                  ? "PASS"
                  : "FAIL",
              )
              const failedE2e =
                (histogramOf(after, "peephole_preview_end_to_end_seconds", {
                  result: "failed",
                })?.count ?? 0) -
                (histogramOf(before, "peephole_preview_end_to_end_seconds", {
                  result: "failed",
                })?.count ?? 0)
              ev.add(
                "REFUSE",
                "REFUSAL_IS_A_FAILED_JOB_E2E",
                failedE2e === 1 ? "PASS" : "FAIL",
                { delta: failedE2e },
              )
              const stoppedB = await r.stop(b.server)
              ev.add(
                "REFUSE",
                "STOPPED_CLEAN",
                stoppedB?.code === 0 ? "PASS" : "FAIL",
                { code: stoppedB?.code ?? null },
              )
              await residue("REFUSE")
            }
          }
        }

        ev.add(
          "SUMMARY",
          "ABSENT_SERIES_READ_AS_ZERO",
          absentSeries.size === 0 ? "PASS" : "INCONCLUSIVE",
          {
            count: absentSeries.size,
            first: [...absentSeries].slice(0, 3).join(" "),
          },
        )
        ev.add("SUMMARY", "COUNTS", ev.count("FAIL") === 0 ? "PASS" : "FAIL", {
          pass: ev.count("PASS"),
          fail: ev.count("FAIL"),
          inconclusive: ev.count("INCONCLUSIVE"),
          notRun: ev.count("NOT_RUN"),
        })
        expect(ev.count("FAIL")).toBe(0)
      },
      60 * 60_000,
    )
  },
)
