/**
 * Pre-Singleflight baseline PILOT and its diagnostics (Linux, root, opt-in ONLY): PEEPHOLE_P5_PILOT=1 plus the
 * real-server gates (PEEPHOLE_B2_REAL_SERVER_CRASH=1, PEEPHOLE_REAL_GVISOR_TESTS=1, PEEPHOLE_M12_REAL_GVISOR_TESTS=1).
 *
 * PEEPHOLE_P5_PILOT_MODE selects what runs (default "pilot"):
 *   pilot    W=1 then W=2 scenarios, one run each (a SMALL pilot, its numbers are not performance results);
 *   diag-r2  ONE W=1 server and ONE scenario, same-key R=2 cold, to look at what is left behind;
 *   w2-start ONE W=2 server started and left idle, no Preview load, to look at the startup alone.
 *
 * The product is unmodified; jobs are seeded through the product's own store (PostgresPreviewJobStore.createOrGet),
 * NOT through the HTTP API: there is no HTTP admission, no HTTP idempotent replay and no API cache hit here.
 * Unexplained residue stops the run before the next load: diagnostics are written first, the run directories are
 * preserved (nothing is released or removed), and only then the server is stopped through its owned-process path.
 */
import { statfs } from "node:fs/promises"
import { afterAll, describe, expect, it } from "vitest"

import {
  PRODUCTION_SMOKE_BUILD_PLAN,
  PRODUCTION_SMOKE_REPOSITORY,
} from "../scripts/production-smoke/fixture"
import { rawGet } from "./support/metricsObservation"
import {
  observeNaturalCleanup,
  writeDiagnostics,
} from "./support/p5Diagnostics"
import {
  EvidenceLog,
  classifyReclaim,
  collectorFresh,
  cpuTicks,
  exactQuantile,
  histogramCountDelta,
  load1,
  memAvailableMb,
  parseWorkerLog,
  readHostTruth,
  rssBytes,
  seedQueuedJob,
  seriesDelta,
  seriesValue,
  systemCpuBusySeconds,
  waitTerminal,
} from "./support/p5RealHarness"
import { prepareRealRun, sleep, type RealRun } from "./support/p5RealRun"
import {
  buildsOverlap,
  correspondence,
  overlapMs,
  planFor,
  resolvePilotMode,
  timelineOf,
  type PilotMode,
  type StampedLogLine,
} from "./support/p5Pilot"
import { realServerCrashEnabled } from "./support/serverCrashHarness"

const ENABLED =
  realServerCrashEnabled(process.env) && process.env.PEEPHOLE_P5_PILOT === "1"
/** An unknown mode never runs anything: the error is raised before a server, a database or a directory exists. */
const MODE_RESOLUTION: { mode: PilotMode } | { error: string } = (() => {
  try {
    return { mode: resolvePilotMode(process.env.PEEPHOLE_P5_PILOT_MODE) }
  } catch (error) {
    return { error: (error as Error).message }
  }
})()
const MODE: PilotMode =
  "mode" in MODE_RESOLUTION ? MODE_RESOLUTION.mode : "w2-start"
const RUN_TAG = String(Date.now())
/**
 * The queue Singleflight switch of the server under test, from PEEPHOLE_P5_QUEUE_SINGLEFLIGHT ("1" on; unset or "0" off;
 * anything else is refused before a server exists). It is the ONLY difference between the official OFF baseline runs and
 * the ON runs; it is recorded in the context line and in every row.
 */
const QUEUE_SINGLEFLIGHT = ((): "0" | "1" => {
  const value = process.env.PEEPHOLE_P5_QUEUE_SINGLEFLIGHT
  if (value === undefined || value === "" || value === "0") return "0"
  if (value === "1") return "1"
  throw new Error("PEEPHOLE_P5_QUEUE_SINGLEFLIGHT must be unset, 0 or 1")
})()
const POLL_MS = 100
const COLLECTOR_INTERVAL_MS = 15_000
const MAINTENANCE_MS = 30_000
const SCENARIO_TIMEOUT_MS = 600_000
const NATURAL_OBSERVATION_SECONDS = 75

const PLAN = planFor(MODE)

class StopRun extends Error {}

describe.skipIf(!ENABLED)(
  "P5 Singleflight baseline pilot and diagnostics (Linux opt-in)",
  () => {
    let run: RealRun | undefined
    afterAll(async () => {
      if (!run) return
      const closed = await run.close()
      process.stdout.write(
        `[p5-pilot-teardown] preserved=${String(closed.preserved)} manualInspection=${String(closed.manualInspection)} preserveReason=${run.preserveReason() ?? "none"}\n`,
      )
    })

    it(
      `mode ${MODE}`,
      async () => {
        if ("error" in MODE_RESOLUTION) throw new Error(MODE_RESOLUTION.error)
        const ev = new EvidenceLog((t) => process.stdout.write(t))
        run = await prepareRealRun(process.env)
        const r = run
        process.stdout.write(
          `[p5-pilot-context] ${JSON.stringify({ mode: MODE, queueSingleflight: QUEUE_SINGLEFLIGHT, productSha: r.sourceSha, fixtureRepository: `${PRODUCTION_SMOKE_REPOSITORY.owner}/${PRODUCTION_SMOKE_REPOSITORY.name}`, fixtureSha: PRODUCTION_SMOKE_REPOSITORY.commitSha, entryPath: "PostgresPreviewJobStore.createOrGet (no HTTP API)", pollMs: POLL_MS, latencyMeaning: "DB submit to terminal state observed by polling the job row", collectorIntervalMs: COLLECTOR_INTERVAL_MS, node: process.version })}\n`,
        )
        const scrape = async (port: number): Promise<string | null> => {
          const response = await rawGet(port, {}, 5_000)
          return response?.status === 200 ? response.body : null
        }
        const verdictOf = (value: number | undefined, expected: number) =>
          value === undefined
            ? "INCONCLUSIVE"
            : value === expected
              ? "PASS"
              : "FAIL"

        for (const stage of PLAN) {
          const stageTag = `W${String(stage.workers)}${stage.repetition === undefined ? "" : `-rep${String(stage.repetition)}`}`
          const started = await r.start({
            metrics: true,
            maxStdoutLines: 100_000,
            overrides: {
              PEEPHOLE_WORKER_CONCURRENCY: String(stage.workers),
              PEEPHOLE_MAINTENANCE_INTERVAL_MS: String(MAINTENANCE_MS),
              PEEPHOLE_QUEUE_SINGLEFLIGHT: QUEUE_SINGLEFLIGHT,
            },
          })
          const listening =
            started === null
              ? "NOT_SPAWNED"
              : await r.awaitListening(started.server)
          if (
            started === null ||
            started.metricsPort === null ||
            listening !== "LISTENING"
          ) {
            ev.add(stageTag, "SERVER_STARTED", "INCONCLUSIVE", { listening })
            await writeDiagnostics({
              tag: `${stageTag}-start`,
              reasons: ["SERVER_DID_NOT_REACH_LISTENING", listening],
              bundlesDir: r.roots.bundlesDir,
              leaseDir: r.roots.networkLeaseDir,
              runscRoot: r.roots.runscRoot,
              stdoutLines: started?.server.stdoutLines ?? [],
              stderrLines: started?.server.stderrLines ?? [],
              exit: started
                ? {
                    code: started.server.child.exitCode,
                    signal: started.server.child.signalCode,
                  }
                : null,
              metricsText: null,
              metricsAtIso: new Date().toISOString(),
            })
            r.preserveRunDirectories(`${stageTag}-start-failed`)
            throw new StopRun("PILOT_SERVER_NOT_STARTED")
          }
          const { server } = started
          const port = started.metricsPort
          const pid = server.child.pid as number
          await sleep(COLLECTOR_INTERVAL_MS + 10_000)

          if (stage.scenarios.length === 0) {
            // startup-only observation: no Preview load at all
            const text = await scrape(port)
            const concurrencyLine = server.stdoutLines.find((l) =>
              l.includes("static concurrency="),
            )
            const loopsIdle = text
              ? seriesValue(text, "peephole_worker_loops", {
                  family: "static",
                  state: "idle",
                })
              : undefined
            ev.add(
              stageTag,
              "STARTUP_LINE_CONCURRENCY",
              concurrencyLine?.includes(
                `static concurrency=${String(stage.workers)}`,
              )
                ? "PASS"
                : "FAIL",
              {
                line: concurrencyLine ?? null,
              },
            )
            ev.add(
              stageTag,
              "STATIC_LOOPS_IDLE",
              verdictOf(loopsIdle, stage.workers),
              { metric: loopsIdle ?? null, expected: stage.workers },
            )
            ev.add(
              stageTag,
              "METRICS_LISTENER_ANSWERS",
              text === null ? "FAIL" : "PASS",
            )
            ev.add(stageTag, "STDERR_LINES", "PASS", {
              count: server.stderrLines?.length ?? null,
            })
            const truth = await readHostTruth(
              r.roots.bundlesDir,
              r.roots.networkLeaseDir,
            )
            const reclaim = classifyReclaim(truth)
            ev.add(
              stageTag,
              "IDLE_NO_RESIDUE",
              reclaim.clean ? "PASS" : "FAIL",
              { reasons: reclaim.reasons.join(",") },
            )
          }

          for (const scenario of stage.scenarios) {
            const label = `${stageTag}-${scenario.name}`
            const logBefore = server.stdoutLines.length
            const stderrBefore = server.stderrLines?.length ?? 0
            const before = await scrape(port)
            const cpu0 = await cpuTicks(pid)
            const sys0 = await systemCpuBusySeconds()
            const stats0 = await statfs(r.roots.bundlesDir)
            const free0 = Number(stats0.bavail) * Number(stats0.bsize)
            let maxDupJobs: number | null = null
            let maxDupKeys: number | null = null
            let maxExecDupJobs: number | null = null
            let maxExecDupKeys: number | null = null
            let maxBlockedSameKey: number | null = null
            let maxLeasesMetric: number | null = null
            let maxAllocMetric: number | null = null
            let maxLeasesTruth = 0
            let maxAllocTruth = 0
            let peakLoad = 0
            let minMem = Number.POSITIVE_INFINITY
            let peakRss = 0
            let scrapeFailures = 0
            let sampling = true
            const maxOf = (
              current: number | null,
              value: number | undefined,
            ) => (value === undefined ? current : Math.max(current ?? 0, value))
            const maintenanceTimeline: Array<{ atMs: number; okRuns: number }> =
              []
            let lastMaintenance: number | undefined
            const sampler = (async () => {
              while (sampling) {
                const text = await scrape(port)
                if (text === null) scrapeFailures += 1
                else {
                  const runs = seriesValue(
                    text,
                    "peephole_maintenance_runs_total",
                    { task: "container", result: "ok" },
                  )
                  if (runs !== undefined && runs !== lastMaintenance) {
                    maintenanceTimeline.push({ atMs: Date.now(), okRuns: runs })
                    lastMaintenance = runs
                  }
                  maxDupJobs = maxOf(
                    maxDupJobs,
                    seriesValue(
                      text,
                      "peephole_shared_inflight_duplicate_jobs",
                    ),
                  )
                  maxDupKeys = maxOf(
                    maxDupKeys,
                    seriesValue(
                      text,
                      "peephole_shared_inflight_duplicate_keys",
                    ),
                  )
                  maxExecDupJobs = maxOf(
                    maxExecDupJobs,
                    seriesValue(
                      text,
                      "peephole_shared_executing_duplicate_jobs",
                    ),
                  )
                  maxExecDupKeys = maxOf(
                    maxExecDupKeys,
                    seriesValue(
                      text,
                      "peephole_shared_executing_duplicate_keys",
                    ),
                  )
                  maxBlockedSameKey = maxOf(
                    maxBlockedSameKey,
                    seriesValue(text, "peephole_shared_queue_blocked_same_key"),
                  )
                  maxLeasesMetric = maxOf(
                    maxLeasesMetric,
                    seriesValue(text, "peephole_host_network_leases"),
                  )
                  maxAllocMetric = maxOf(
                    maxAllocMetric,
                    seriesValue(text, "peephole_host_sandbox_allocations"),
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

            // every request is sent back to back with its OWN idempotency key and job id (a store-level insert, no HTTP)
            const t0 = performance.now()
            const t0Epoch = Date.now()
            const seeded: Array<{
              jobId: string
              sentAt: number
              sentEpochMs: number
            }> = []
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
              seeded.push({
                jobId: result.jobId,
                sentAt: sent,
                sentEpochMs: Date.now(),
              })
              if (!result.created) {
                sampling = false
                await sampler
                ev.add(label, "STORE_CREATED_A_NEW_JOB", "FAIL", { index: i })
                throw new StopRun("PILOT_STORE_RETURNED_AN_EXISTING_JOB")
              }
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
            const stats1 = await statfs(r.roots.bundlesDir)
            const free1 = Number(stats1.bavail) * Number(stats1.bsize)

            // quiesce: two collector intervals, then compare with the host
            await sleep(2 * COLLECTOR_INTERVAL_MS + 5_000)
            const after = await scrape(port)
            const truth = await readHostTruth(
              r.roots.bundlesDir,
              r.roots.networkLeaseDir,
            )
            const log = parseWorkerLog(server.stdoutLines.slice(logBefore))
            const ids = new Set(seeded.map((s) => s.jobId))
            const mine = log.filter(
              (l) => l.correlationId !== undefined && ids.has(l.correlationId),
            )
            const stampedAll = server.stdoutLines
              .slice(logBefore)
              .map((line, i) => ({
                line,
                at: (server.stdoutAtMs ?? [])[logBefore + i],
              }))
            const stamped: StampedLogLine[] = []
            for (const entry of stampedAll) {
              const parsed = parseWorkerLog([entry.line])[0]
              if (parsed && entry.at !== undefined)
                stamped.push({ ...parsed, atMs: entry.at })
            }
            const timelines = seeded.map((job) =>
              timelineOf(job.jobId, stamped),
            )
            const match = correspondence(timelines)
            const overlap = buildsOverlap(timelines)
            const rel = (value: number | null) =>
              value === null ? null : value - t0Epoch
            process.stdout.write(
              `[p5-pilot-jobs] ${JSON.stringify({
                scenario: label,
                maintenanceOkRunsAtMs: maintenanceTimeline.map((m) => ({
                  tMs: rel(m.atMs),
                  okRuns: m.okRuns,
                })),
                jobs: seeded.map((job, i) => {
                  const t = timelines[i]
                  const w = waited[i]
                  return {
                    job: job.jobId.slice(0, 8),
                    submittedAtMs: rel(job.sentEpochMs),
                    startedMs: rel(t?.startedAtMs ?? null),
                    cacheResult: t?.cacheResult ?? null,
                    allocatedMs: rel(t?.allocatedAtMs ?? null),
                    buildStartMs: rel(t?.buildStartMs ?? null),
                    buildEndMs: rel(t?.buildEndMs ?? null),
                    buildOutcome: t?.buildOutcome ?? null,
                    completedMs: rel(t?.completedAtMs ?? null),
                    failedMs: rel(t?.failedAtMs ?? null),
                    cleanupMs: rel(t?.cleanupAtMs ?? null),
                    cleanupOutcome: t?.cleanupOutcome ?? null,
                    terminalObservedMs: w
                      ? Math.round(w.observedAtMs - t0)
                      : null,
                    status: w?.row?.status ?? null,
                  }
                }),
                buildsOverlap: overlap,
                buildOverlapMs: overlapMs(timelines),
              })}
`,
            )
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
            const buildsMetric = histogramCountDelta(
              before,
              after,
              "peephole_worker_phase_duration_seconds",
              { phase: "build" },
            )
            const allocLog = mine.filter(
              (l) => l.event === "sandbox_allocated",
            ).length
            const cleanupLog = mine.filter(
              (l) => l.event === "cleanup_finished",
            )
            const queueWaits = mine
              .filter((l) => l.event === "job_started")
              .map((l) => (l as { queueWaitMs?: number }).queueWaitMs)
              .filter((v): v is number => typeof v === "number")
              .map((v) => v / 1000)
            const workerReuse = seriesDelta(
              before,
              after,
              "peephole_worker_cache_recheck_total",
              { result: "reused" },
            )
            const reclaim = classifyReclaim(truth)
            const row = {
              scenario: label,
              mode: MODE,
              workers: stage.workers,
              cache: scenario.cache,
              requests: scenario.requests,
              storeJobsCreated: seeded.length,
              distinctJobIds: ids.size,
              httpReplay: "NOT_APPLICABLE",
              apiAdmissionHit: "NOT_APPLICABLE",
              ready,
              failed,
              timedOut,
              sandboxAllocationsMetric:
                seriesDelta(
                  before,
                  after,
                  "peephole_host_sandbox_admission_total",
                  { result: "admitted" },
                ) ?? null,
              sandboxAllocationsLog: allocLog,
              buildsEndedLog: buildsLog,
              buildsEndedOkLog: buildsLogOk,
              buildsEndedMetric: buildsMetric ?? null,
              installsEndedLog: mine.filter(
                (l) => l.event === "phase_finished" && l.phase === "install",
              ).length,
              workerReuse: workerReuse ?? null,
              cleanupEventsLog: cleanupLog.length,
              cleanupFailedLog: cleanupLog.filter((l) => l.outcome === "failed")
                .length,
              dupJobsMaxObservedLowerBound: maxDupJobs,
              dupKeysMaxObservedLowerBound: maxDupKeys,
              queueSingleflight: QUEUE_SINGLEFLIGHT,
              // the three Singleflight gauges as sampled every second (the collector itself refreshes every 15 s:
              // a short overlap or block between two collector runs is NOT seen; null = never observed)
              execDupJobsMaxObservedLowerBound: maxExecDupJobs,
              execDupKeysMaxObservedLowerBound: maxExecDupKeys,
              blockedSameKeyMaxObservedLowerBound: maxBlockedSameKey,
              leasesFinishedLog: mine.filter(
                (l) => l.event === "lease_finished",
              ).length,
              maxLeaseAttemptLog: mine.reduce(
                (m, l) =>
                  Math.max(
                    m,
                    l.event === "lease_finished" ? (l.attempt ?? 0) : 0,
                  ),
                0,
              ),
              queueWaitSecondsPerJob: queueWaits.map((v) =>
                Number(v.toFixed(2)),
              ),
              submitToTerminalSecondsPerJob: latencies.map((v) =>
                Number(v.toFixed(2)),
              ),
              submitToTerminalP50Exact: exactQuantile(latencies, 0.5) ?? null,
              submitToTerminalMaxExact: exactQuantile(latencies, 1) ?? null,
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
              scrapeFailuresDuringRun: scrapeFailures,
              afterTruth: truth,
              afterMetricAllocations:
                after === null
                  ? null
                  : (seriesValue(after, "peephole_host_sandbox_allocations") ??
                    null),
              afterMetricLeases:
                after === null
                  ? null
                  : (seriesValue(after, "peephole_host_network_leases") ??
                    null),
              collectorsFreshAfter: {
                sandbox:
                  collectorFresh(
                    after,
                    "host_sandbox",
                    (2 * COLLECTOR_INTERVAL_MS) / 1000,
                  ) ?? null,
                network:
                  collectorFresh(
                    after,
                    "host_network",
                    (2 * COLLECTOR_INTERVAL_MS) / 1000,
                  ) ?? null,
              },
              e2eReadyMissCount:
                histogramCountDelta(
                  before,
                  after,
                  "peephole_preview_end_to_end_seconds",
                  { result: "ready_miss" },
                ) ?? null,
              e2eFailedCount:
                histogramCountDelta(
                  before,
                  after,
                  "peephole_preview_end_to_end_seconds",
                  { result: "failed" },
                ) ?? null,
              jobDurationOkCount:
                histogramCountDelta(
                  before,
                  after,
                  "peephole_worker_job_duration_seconds",
                  { outcome: "ok" },
                ) ?? null,
            }
            process.stdout.write(`[p5-pilot-row] ${JSON.stringify(row)}\n`)

            ev.add(
              label,
              "SCRAPES_AVAILABLE",
              before === null || after === null ? "INCONCLUSIVE" : "PASS",
              { failuresDuringRun: scrapeFailures },
            )
            ev.add(
              label,
              "ALL_TERMINAL_NONE_TIMED_OUT",
              timedOut === 0 ? "PASS" : "FAIL",
              { timedOut },
            )
            ev.add(
              label,
              "STORE_JOBS_EQUAL_REQUESTS",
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
              buildsMetric === undefined
                ? "INCONCLUSIVE"
                : buildsMetric === buildsLog
                  ? "PASS"
                  : "FAIL",
              { log: buildsLog, metric: buildsMetric ?? null },
            )
            ev.add(
              label,
              "READY_EQUALS_BUILT_PLUS_REUSED",
              workerReuse === undefined
                ? "INCONCLUSIVE"
                : ready === buildsLogOk + workerReuse
                  ? "PASS"
                  : "FAIL",
              { ready, builtOk: buildsLogOk, reused: workerReuse ?? null },
            )
            ev.add(
              label,
              "EACH_JOB_ALLOCATION_HAS_ITS_OWN_CLEANUP_EVENT",
              match.ok ? "PASS" : "FAIL",
              { problems: match.problems.join("; ") },
            )
            ev.add(
              label,
              "BUILDS_OVERLAPPED_IN_TIME",
              overlap === "unknown" ? "INCONCLUSIVE" : "PASS",
              { overlap, overlapMs: overlapMs(timelines) },
            )
            if (stage.workers >= 2 && scenario.requests >= 2) {
              // two separate builds at the same time are what this run looks for; anything else is not shown, not refuted
              const builtJobs = timelines.filter(
                (t) => t.buildOutcome !== null,
              ).length
              ev.add(
                label,
                "DUPLICATE_CONCURRENT_BUILD_OBSERVED",
                overlap === "yes" && builtJobs >= 2 ? "PASS" : "INCONCLUSIVE",
                { builtJobs, overlap, overlapMs: overlapMs(timelines) },
              )
            }
            ev.add(
              label,
              "EVERY_ALLOCATION_HAS_A_CLEANUP_EVENT",
              cleanupLog.length === allocLog ? "PASS" : "FAIL",
              {
                allocations: allocLog,
                cleanupEvents: cleanupLog.length,
                cleanupFailed: row.cleanupFailedLog,
              },
            )

            const metricsAgree =
              after !== null &&
              row.afterMetricAllocations === 0 &&
              row.afterMetricLeases === 0 &&
              row.collectorsFreshAfter.sandbox === true &&
              row.collectorsFreshAfter.network === true
            ev.add(
              label,
              "RECLAIMED_AFTER",
              reclaim.clean
                ? "PASS"
                : reclaim.unknown
                  ? "INCONCLUSIVE"
                  : "FAIL",
              { reasons: reclaim.reasons.join(",") },
            )
            ev.add(
              label,
              "METRICS_AGREE_AFTER",
              after === null || row.collectorsFreshAfter.sandbox === null
                ? "INCONCLUSIVE"
                : metricsAgree
                  ? "PASS"
                  : "FAIL",
            )

            if (!reclaim.clean) {
              // 1. everything worth keeping, BEFORE anything is stopped or released
              const at = new Date().toISOString()
              await writeDiagnostics({
                tag: `${label}-residue`,
                reasons: reclaim.reasons,
                bundlesDir: r.roots.bundlesDir,
                leaseDir: r.roots.networkLeaseDir,
                runscRoot: r.roots.runscRoot,
                stdoutLines: server.stdoutLines.slice(logBefore),
                stderrLines: (server.stderrLines ?? []).slice(stderrBefore),
                exit: {
                  code: server.child.exitCode,
                  signal: server.child.signalCode,
                },
                metricsText: after,
                metricsAtIso: at,
              })
              // 2. watch, without any load, whether the server's own cleanup or reaper removes it, and when
              const natural = await observeNaturalCleanup(
                r.roots.bundlesDir,
                r.roots.networkLeaseDir,
                NATURAL_OBSERVATION_SECONDS,
                (t) => classifyReclaim(t).clean,
                sleep,
              )
              const finalText = await scrape(port)
              process.stdout.write(
                `[p5-pilot-natural] ${JSON.stringify({ label, firstSeenClean: natural.firstSeenClean, secondsToClean: natural.secondsToClean, timeline: natural.timeline.filter((_, i) => i % 5 === 0) })}\n`,
              )
              await writeDiagnostics({
                tag: `${label}-after-natural-observation`,
                reasons: reclaim.reasons,
                bundlesDir: r.roots.bundlesDir,
                leaseDir: r.roots.networkLeaseDir,
                runscRoot: r.roots.runscRoot,
                stdoutLines: server.stdoutLines.slice(-60),
                stderrLines: (server.stderrLines ?? []).slice(-60),
                exit: {
                  code: server.child.exitCode,
                  signal: server.child.signalCode,
                },
                metricsText: finalText,
                metricsAtIso: new Date().toISOString(),
              })
              ev.add(label, "UNEXPLAINED_RESIDUE_STOPPING", "FAIL", {
                reasons: reclaim.reasons.join(","),
                removedByTheServerItself: natural.firstSeenClean,
                secondsToClean: natural.secondsToClean,
              })
              r.preserveRunDirectories(`${label}-residue`)
              throw new StopRun("PILOT_UNEXPLAINED_RESIDUE")
            }
          }

          const exit = await r.stop(server)
          ev.add(
            stageTag,
            "STOPPED_CLEAN",
            exit?.code === 0 ? "PASS" : "FAIL",
            { code: exit?.code ?? null, signal: exit?.signal ?? null },
          )
          const net = await r.network()
          // runsc's own single null-netns mount per state root is known (FOLLOWUPS F-4) and reported apart
          const mounts = (await r.currentMounts()).filter(
            (m) => !r.mountsBaseline.has(m) && !m.endsWith("/null-netns"),
          )
          ev.add(
            stageTag,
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
          const finalTruth = classifyReclaim(
            await readHostTruth(r.roots.bundlesDir, r.roots.networkLeaseDir),
          )
          ev.add(
            stageTag,
            "DIRECTORIES_CLEAN_AFTER_STOP",
            finalTruth.clean ? "PASS" : "FAIL",
            { reasons: finalTruth.reasons.join(",") },
          )
          if (!finalTruth.clean) {
            r.preserveRunDirectories(`${stageTag}-after-stop`)
            throw new StopRun("PILOT_RESIDUE_AFTER_STOP")
          }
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
