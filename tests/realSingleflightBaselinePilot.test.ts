/**
 * Pre-Singleflight baseline PILOT (Linux, root, opt-in ONLY): PEEPHOLE_P5_PILOT=1 plus the real-server
 * gates (PEEPHOLE_B2_REAL_SERVER_CRASH=1, PEEPHOLE_REAL_GVISOR_TESTS=1, PEEPHOLE_M12_REAL_GVISOR_TESTS=1).
 *
 * A SMALL pilot, one run per scenario, to learn the resource needs, run time and measurability of the real
 * experiment (docs/SINGLEFLIGHT_BASELINE_PLAN.md). Its numbers are NOT performance results. It runs the
 * unmodified production server (metrics ON) as a test-owned child, seeds job rows through the product's own
 * store (each with its OWN idempotency key and its own job id, so every request is a separate job and none
 * is an idempotent replay), and records, per scenario, what the product logged, what /metrics says, what the
 * database says and what the host shows. Nothing is changed in the product; no disk is filled.
 */
import { execFileSync } from "node:child_process"
import { statfs } from "node:fs/promises"
import { afterAll, describe, expect, it } from "vitest"

import {
  PRODUCTION_SMOKE_BUILD_PLAN,
  PRODUCTION_SMOKE_REPOSITORY,
} from "../scripts/production-smoke/fixture"
import { rawGet } from "./support/metricsObservation"
import {
  EvidenceLog,
  cpuTicks,
  exactQuantile,
  histogramOf,
  load1,
  memAvailableMb,
  parseWorkerLog,
  readHostTruth,
  rssBytes,
  seedQueuedJob,
  seriesValue,
  systemCpuBusySeconds,
  waitTerminal,
} from "./support/p5RealHarness"
import { prepareRealRun, sleep, type RealRun } from "./support/p5RealRun"
import { realServerCrashEnabled } from "./support/serverCrashHarness"

const ENABLED =
  realServerCrashEnabled(process.env) && process.env.PEEPHOLE_P5_PILOT === "1"
const RUN_TAG = String(Date.now())
const NEWLINE = String.fromCharCode(10)
const POLL_MS = 100
const COLLECTOR_INTERVAL_MS = 15_000
const SCENARIO_TIMEOUT_MS = 600_000

interface Scenario {
  readonly name: string
  readonly requests: number
  /** Number of distinct cache keys the requests are spread over (1 = all identical). */
  readonly keys: number
  readonly keyGroup: string
  readonly cache: "cold" | "warm"
}

const PLAN: readonly { workers: number; scenarios: readonly Scenario[] }[] = [
  {
    workers: 1,
    scenarios: [
      {
        name: "same-R1-cold",
        requests: 1,
        keys: 1,
        keyGroup: "w1-a",
        cache: "cold",
      },
      {
        name: "same-R1-warm",
        requests: 1,
        keys: 1,
        keyGroup: "w1-a",
        cache: "warm",
      },
      {
        name: "same-R2-cold",
        requests: 2,
        keys: 1,
        keyGroup: "w1-b",
        cache: "cold",
      },
      {
        name: "same-R6-cold",
        requests: 6,
        keys: 1,
        keyGroup: "w1-c",
        cache: "cold",
      },
      {
        name: "diff-R2-cold",
        requests: 2,
        keys: 2,
        keyGroup: "w1-d",
        cache: "cold",
      },
    ],
  },
  {
    workers: 2,
    scenarios: [
      {
        name: "same-R2-cold",
        requests: 2,
        keys: 1,
        keyGroup: "w2-b",
        cache: "cold",
      },
      {
        name: "same-R6-cold",
        requests: 6,
        keys: 1,
        keyGroup: "w2-c",
        cache: "cold",
      },
      {
        name: "diff-R2-cold",
        requests: 2,
        keys: 2,
        keyGroup: "w2-d",
        cache: "cold",
      },
    ],
  },
]

/** Read-only diagnostics printed when a scenario ends with something left behind or a server does not start. */
function diagnostics(
  tag: string,
  lines: readonly string[],
  bundlesDir: string,
  extra: Record<string, string | number | null> = {},
): void {
  const out = (text: string) =>
    process.stdout.write(`[p5-pilot-diag] ${tag} ${text}${NEWLINE}`)
  out(JSON.stringify(extra))
  for (const line of lines.slice(-400)) out(`stdout ${line.slice(0, 400)}`)
  const run = (label: string, command: string, args: string[]) => {
    try {
      const text = execFileSync(command, args, { timeout: 15_000 }).toString()
      for (const line of text.split(NEWLINE).slice(0, 80))
        out(`${label} ${line}`)
    } catch (error) {
      out(`${label} FAILED ${(error as Error).message.slice(0, 120)}`)
    }
  }
  run("tree", "find", [
    bundlesDir,
    "-maxdepth",
    "3",
    "-printf",
    "%y %m %TT %p\n",
  ])
  run("mounts", "findmnt", ["-rn", "-o", "TARGET,FSTYPE,SOURCE"])
  run("loops", "losetup", ["-a"])
  for (const marker of ["find"].flatMap(() => {
    try {
      return execFileSync("find", [
        bundlesDir,
        "-maxdepth",
        "2",
        "-name",
        ".peephole-sandbox.json",
      ])
        .toString()
        .split(NEWLINE)
        .filter(Boolean)
    } catch {
      return []
    }
  }))
    run("marker", "cat", [marker])
}

describe.skipIf(!ENABLED)(
  "P5 Singleflight baseline pilot (Linux opt-in)",
  () => {
    let run: RealRun | undefined
    afterAll(async () => {
      if (!run) return
      const closed = await run.close()
      process.stdout.write(
        `[p5-pilot-teardown] preserved=${String(closed.preserved)} manualInspection=${String(closed.manualInspection)}\n`,
      )
    })

    it(
      "pilot scenarios (one run each)",
      async () => {
        const ev = new EvidenceLog((t) => process.stdout.write(t))
        run = await prepareRealRun(process.env)
        const r = run
        process.stdout.write(
          `[p5-pilot-context] ${JSON.stringify({ productSha: r.sourceSha, fixtureRepository: `${PRODUCTION_SMOKE_REPOSITORY.owner}/${PRODUCTION_SMOKE_REPOSITORY.name}`, fixtureSha: PRODUCTION_SMOKE_REPOSITORY.commitSha, pollMs: POLL_MS, collectorIntervalMs: COLLECTOR_INTERVAL_MS, node: process.version })}\n`,
        )
        const scrape = async (port: number) => {
          const response = await rawGet(port, {}, 5_000)
          return response?.status === 200 ? response.body : null
        }

        for (const stage of PLAN) {
          const started = await r.start({
            metrics: true,
            maxStdoutLines: 100_000,
            overrides: {
              PEEPHOLE_WORKER_CONCURRENCY: String(stage.workers),
              PEEPHOLE_MAINTENANCE_INTERVAL_MS: "30000",
            },
          })
          if (
            !started ||
            started.metricsPort === null ||
            (await r.awaitListening(started.server)) !== "LISTENING"
          ) {
            ev.add(
              `W${String(stage.workers)}`,
              "SERVER_STARTED",
              "INCONCLUSIVE",
            )
            diagnostics(
              `W${String(stage.workers)}-start`,
              started?.server.stdoutLines ?? [],
              r.roots.bundlesDir,
              {
                exitCode: started?.server.child.exitCode ?? null,
                signal: started?.server.child.signalCode ?? null,
              },
            )
            throw new Error("PILOT_SERVER_NOT_STARTED")
          }
          const { server } = started
          const port = started.metricsPort
          const pid = server.child.pid as number
          await sleep(COLLECTOR_INTERVAL_MS + 10_000)

          for (const scenario of stage.scenarios) {
            const label = `W${String(stage.workers)}-${scenario.name}`
            const logBefore = server.stdoutLines.length
            const before = (await scrape(port)) ?? ""
            const cpu0 = await cpuTicks(pid)
            const sys0 = await systemCpuBusySeconds()
            const free0 =
              Number((await statfs(r.roots.bundlesDir)).bavail) *
              Number((await statfs(r.roots.bundlesDir)).bsize)
            let maxDupJobs = 0
            let maxDupKeys = 0
            let maxLeasesMetric = 0
            let maxAllocMetric = 0
            let maxLeasesTruth = 0
            let maxAllocTruth = 0
            let peakLoad = 0
            let minMem = Number.POSITIVE_INFINITY
            let peakRss = 0
            let sampling = true
            const sampler = (async () => {
              while (sampling) {
                const text = await scrape(port)
                if (text) {
                  maxDupJobs = Math.max(
                    maxDupJobs,
                    seriesValue(
                      text,
                      "peephole_shared_inflight_duplicate_jobs",
                    ) ?? 0,
                  )
                  maxDupKeys = Math.max(
                    maxDupKeys,
                    seriesValue(
                      text,
                      "peephole_shared_inflight_duplicate_keys",
                    ) ?? 0,
                  )
                  maxLeasesMetric = Math.max(
                    maxLeasesMetric,
                    seriesValue(text, "peephole_host_network_leases") ?? 0,
                  )
                  maxAllocMetric = Math.max(
                    maxAllocMetric,
                    seriesValue(text, "peephole_host_sandbox_allocations") ?? 0,
                  )
                }
                const t = await readHostTruth(
                  r.roots.bundlesDir,
                  r.roots.networkLeaseDir,
                )
                maxLeasesTruth = Math.max(maxLeasesTruth, t?.leases ?? 0)
                maxAllocTruth = Math.max(maxAllocTruth, t?.bundles ?? 0)
                peakLoad = Math.max(peakLoad, (await load1()) ?? 0)
                minMem = Math.min(
                  minMem,
                  (await memAvailableMb()) ?? Number.POSITIVE_INFINITY,
                )
                peakRss = Math.max(peakRss, (await rssBytes(pid)) ?? 0)
                await sleep(1_000)
              }
            })()

            // all requests are sent back to back, each with its own idempotency key and job id
            const t0 = performance.now()
            const seeded: Array<{ jobId: string; sentAt: number }> = []
            for (let i = 0; i < scenario.requests; i += 1) {
              const keyIndex = i % scenario.keys
              const sent = performance.now()
              const result = await seedQueuedJob(
                r.database,
                {
                  requesterId: `p5-pilot-${scenario.keyGroup}-${String(i)}`,
                  idempotencyKey: `p5-pilot-${label}-${String(i)}-${String(Date.now())}-aaaa`,
                  repository: PRODUCTION_SMOKE_REPOSITORY,
                  plan: PRODUCTION_SMOKE_BUILD_PLAN,
                  runnerVersion: `production-2-pilot-${RUN_TAG}-${scenario.keyGroup}-k${String(keyIndex)}`,
                  deadlineMs: 2 * 60 * 60_000,
                },
                () => crypto.randomUUID(),
              )
              if (!result.created) throw new Error("PILOT_REQUEST_WAS_A_REPLAY")
              seeded.push({ jobId: result.jobId, sentAt: sent })
            }
            const waited = await Promise.all(
              seeded.map(async (job) => ({
                job,
                ...(await waitTerminal(r.database, job.jobId, {
                  timeoutMs: SCENARIO_TIMEOUT_MS,
                  pollMs: POLL_MS,
                })),
              })),
            )
            const wallSeconds = (performance.now() - t0) / 1000
            sampling = false
            await sampler
            const cpu1 = await cpuTicks(pid)
            const sys1 = await systemCpuBusySeconds()
            const free1 =
              Number((await statfs(r.roots.bundlesDir)).bavail) *
              Number((await statfs(r.roots.bundlesDir)).bsize)

            // quiesce: two collector intervals, then compare with the host
            await sleep(2 * COLLECTOR_INTERVAL_MS + 5_000)
            const after = (await scrape(port)) ?? ""
            const truth = await readHostTruth(
              r.roots.bundlesDir,
              r.roots.networkLeaseDir,
            )
            const log = parseWorkerLog(server.stdoutLines.slice(logBefore))
            const ids = new Set(seeded.map((s) => s.jobId))
            const mine = log.filter(
              (l) => l.correlationId !== undefined && ids.has(l.correlationId),
            )
            const delta = (name: string, labels: Record<string, string> = {}) =>
              (seriesValue(after, name, labels) ?? 0) -
              (seriesValue(before, name, labels) ?? 0)
            const histDelta = (name: string, labels: Record<string, string>) =>
              (histogramOf(after, name, labels)?.count ?? 0) -
              (histogramOf(before, name, labels)?.count ?? 0)
            const ready = waited.filter((w) => w.row?.status === "ready").length
            const failed = waited.filter(
              (w) => w.row?.status === "failed",
            ).length
            const timedOut = waited.filter((w) => w.timedOut).length
            const latencies = waited.map(
              (w) => (w.observedAtMs - w.job.sentAt) / 1000,
            )
            const buildsLog = mine.filter(
              (l) => l.event === "phase_finished" && l.phase === "build",
            ).length
            const buildsLogOk = mine.filter(
              (l) =>
                l.event === "phase_finished" &&
                l.phase === "build" &&
                l.outcome === "ok",
            ).length
            const buildsMetric = histDelta(
              "peephole_worker_phase_duration_seconds",
              { phase: "build" },
            )
            const allocLog = mine.filter(
              (l) => l.event === "sandbox_allocated",
            ).length
            const queueWaits = mine
              .filter((l) => l.event === "job_started")
              .map((l) => (l as { queueWaitMs?: number }).queueWaitMs)
              .filter((v): v is number => typeof v === "number")
              .map((v) => v / 1000)
            const row = {
              scenario: label,
              workers: stage.workers,
              cache: scenario.cache,
              requests: scenario.requests,
              jobsCreated: seeded.length,
              distinctJobIds: ids.size,
              ready,
              failed,
              timedOut,
              sandboxAllocationsMetric: delta(
                "peephole_host_sandbox_admission_total",
                { result: "admitted" },
              ),
              sandboxAllocationsLog: allocLog,
              buildsEndedLog: buildsLog,
              buildsEndedOkLog: buildsLogOk,
              buildsEndedMetric: buildsMetric,
              installsEndedLog: mine.filter(
                (l) => l.event === "phase_finished" && l.phase === "install",
              ).length,
              workerReuse: delta("peephole_worker_cache_recheck_total", {
                result: "reused",
              }),
              admissionHit: 0,
              dupJobsMaxObservedLowerBound: maxDupJobs,
              dupKeysMaxObservedLowerBound: maxDupKeys,
              queueWaitSecondsPerJob: queueWaits.map((v) =>
                Number(v.toFixed(2)),
              ),
              clientLatencySecondsPerJob: latencies.map((v) =>
                Number(v.toFixed(2)),
              ),
              clientLatencyP50Exact: exactQuantile(latencies, 0.5) ?? null,
              clientLatencyMaxExact: exactQuantile(latencies, 1) ?? null,
              pollMs: POLL_MS,
              wallSeconds: Number(wallSeconds.toFixed(1)),
              serverCpuSeconds:
                cpu0 === null || cpu1 === null ? null : (cpu1 - cpu0) / 100,
              systemCpuBusySeconds:
                sys0 === null || sys1 === null
                  ? null
                  : Number((sys1 - sys0).toFixed(1)),
              peakLoad1: Number(peakLoad.toFixed(2)),
              minMemAvailableMb: Number.isFinite(minMem) ? minMem : null,
              peakServerRssMb: Math.round(peakRss / 1048576),
              diskFreeDeltaMb: Math.round((free0 - free1) / 1048576),
              peakLeasesMetric: maxLeasesMetric,
              peakLeasesTruth: maxLeasesTruth,
              peakAllocationsMetric: maxAllocMetric,
              peakAllocationsTruth: maxAllocTruth,
              afterBundles: truth?.bundles ?? null,
              afterRetired: truth?.retired ?? null,
              afterLeases: truth?.leases ?? null,
              afterMetricAllocations:
                seriesValue(after, "peephole_host_sandbox_allocations") ?? null,
              afterMetricLeases:
                seriesValue(after, "peephole_host_network_leases") ?? null,
              e2eReadyMissCount: histDelta(
                "peephole_preview_end_to_end_seconds",
                { result: "ready_miss" },
              ),
              e2eFailedCount: histDelta("peephole_preview_end_to_end_seconds", {
                result: "failed",
              }),
              jobDurationOkCount: histDelta(
                "peephole_worker_job_duration_seconds",
                { outcome: "ok" },
              ),
              httpReplay: 0,
            }
            process.stdout.write(`[p5-pilot-row] ${JSON.stringify(row)}\n`)
            if (
              truth === null ||
              truth.bundles !== 0 ||
              truth.retired !== 0 ||
              truth.leases !== 0
            )
              diagnostics(
                label,
                server.stdoutLines.slice(logBefore),
                r.roots.bundlesDir,
                {
                  cleanupOkDelta: delta("peephole_worker_cleanup_total", {
                    outcome: "ok",
                  }),
                  cleanupFailedDelta: delta("peephole_worker_cleanup_total", {
                    outcome: "failed",
                  }),
                  bundles: truth?.bundles ?? null,
                  retired: truth?.retired ?? null,
                },
              )
            // reconciliation checks (a disagreement is a finding, not a pilot number)
            ev.add(
              label,
              "ALL_TERMINAL_NONE_TIMED_OUT",
              timedOut === 0 ? "PASS" : "FAIL",
              { timedOut },
            )
            ev.add(
              label,
              "REQUESTS_EQUAL_DISTINCT_JOBS",
              ids.size === scenario.requests ? "PASS" : "FAIL",
              { distinct: ids.size },
            )
            ev.add(
              label,
              "READY_PLUS_FAILED_EQUALS_JOBS",
              ready + failed === scenario.requests ? "PASS" : "FAIL",
              { ready, failed },
            )
            ev.add(
              label,
              "BUILDS_LOG_EQUALS_METRIC",
              buildsLog === buildsMetric ? "PASS" : "FAIL",
              { log: buildsLog, metric: buildsMetric },
            )
            ev.add(
              label,
              "READY_EQUALS_BUILT_PLUS_REUSED",
              ready === buildsLogOk + row.workerReuse ? "PASS" : "INCONCLUSIVE",
              { ready, builtOk: buildsLogOk, reused: row.workerReuse },
            )
            ev.add(
              label,
              "RECLAIMED_AFTER",
              truth !== null &&
                truth.bundles === 0 &&
                truth.retired === 0 &&
                truth.leases === 0 &&
                row.afterMetricAllocations === 0 &&
                row.afterMetricLeases === 0
                ? "PASS"
                : "FAIL",
              {
                bundles: truth?.bundles ?? null,
                leases: truth?.leases ?? null,
              },
            )
          }

          const exit = await r.stop(server)
          ev.add(
            `W${String(stage.workers)}`,
            "STOPPED_CLEAN",
            exit?.code === 0 ? "PASS" : "FAIL",
            { code: exit?.code ?? null },
          )
          const net = await r.network()
          // runsc's own single null-netns mount per state root is known (FOLLOWUPS F-4) and reported apart
          const mounts = (await r.currentMounts()).filter(
            (m) => !r.mountsBaseline.has(m) && !m.endsWith("/null-netns"),
          )
          ev.add(
            `W${String(stage.workers)}`,
            "NO_NETWORK_OR_MOUNT_RESIDUE",
            net.namespaces + net.links + net.rules + mounts.length === 0
              ? "PASS"
              : "FAIL",
            {
              namespaces: net.namespaces,
              links: net.links,
              rules: net.rules,
              mounts: mounts.length,
            },
          )
        }
        ev.add("SUMMARY", "COUNTS", ev.count("FAIL") === 0 ? "PASS" : "FAIL", {
          pass: ev.count("PASS"),
          fail: ev.count("FAIL"),
          inconclusive: ev.count("INCONCLUSIVE"),
        })
        expect(ev.count("FAIL")).toBe(0)
      },
      3 * 60 * 60_000,
    )
  },
)
