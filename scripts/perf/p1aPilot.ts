/**
 * P1A static-pipeline pilot harness (measurement only; no product code is
 * changed and no concurrency policy is altered).
 *
 * It composes the SAME product classes the production server composes for
 * static previews -- PostgreSQL control plane + queue, composeProductionWorker
 * (real gVisor, veth/NAT, loop-backed ext4 workspace) and N PreviewWorkerLoop
 * instances -- against a dedicated test database and test-owned directories.
 * It does NOT start the HTTP API, OAuth, routing or the full-stack/backend
 * loops, so API/HTTP latency is not measured here.
 *
 * Requires root on a dedicated Linux test host; see docs/P1A_PERF_BASELINE.md.
 */
import { execFileSync } from "node:child_process"
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statfsSync,
  writeFileSync,
} from "node:fs"
import { rm } from "node:fs/promises"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { Client } from "pg"

import { HmacPreviewArtifactSigner } from "../../services/preview-api/inMemoryAdapters"
import { composePostgresControlPlane } from "../../services/preview-api/postgres/compose"
import { PgPoolDatabase } from "../../services/preview-api/postgres/database"
import { applyPostgresMigrations } from "../../services/preview-api/postgres/migrate"
import { composeProductionWorker } from "../../services/preview-worker/gvisor/composeProductionWorker"
import { NetworkAllocationRegistry } from "../../services/preview-worker/gvisor/networkAllocationRegistry"
import { VethNatNetworkProvisioner } from "../../services/preview-worker/gvisor/networkNamespace"
import {
  DEFAULT_HOST_DISK_RESERVE_BYTES,
  DEFAULT_SANDBOX_DISK_LIMIT_BYTES,
  LoopbackSandboxDiskManager,
} from "../../services/preview-worker/gvisor/sandboxDisk"
import { NetworkLeaseManager } from "../../services/preview-worker/gvisor/subnetAllocator"
import { PreviewWorkerLoop } from "../../services/preview-worker/workerLoop"
import type { PreviewJob, PreviewRequester } from "../../types/preview"
import {
  PRODUCTION_SMOKE_BUILD_PLAN,
  PRODUCTION_SMOKE_REPOSITORY,
} from "../production-smoke/fixture"

const env = process.env
function need(name: string): string {
  const value = env[name]
  if (!value) throw new Error(`${name} is required`)
  return value
}
const num = (name: string, fallback: number): number =>
  env[name] ? Number(env[name]) : fallback

const PARENT = need("P1A_PARENT") // dedicated test-owned directory
const ROOTFS = need("P1A_ROOTFS")
const OUT = need("P1A_OUT")
const ADMIN_URL = need("P1A_PG_ADMIN_URL") // never printed
const WIN_SAMPLE = env.P1A_WIN_SAMPLE ?? ""
const STEPS = (env.P1A_STEPS ?? "1:1:3,1:3:1,1:6:1,2:2:2,3:3:2,4:4:2,6:6:2")
  .split(",")
  .map((spec) => {
    const [workers, requests, waves] = spec.split(":").map(Number)
    return { workers: workers ?? 1, requests: requests ?? 1, waves: waves ?? 1 }
  })
// Hard stop criteria (any breach aborts the remaining plan).
const GUARD = {
  minMemAvailMb: num("P1A_GUARD_MIN_MEM_MB", 1500),
  maxSwapUsedMb: num("P1A_GUARD_MAX_SWAP_MB", 1024),
  maxPsiMemAvg10: num("P1A_GUARD_PSI_MEM", 20),
  maxPsiCpuAvg10: num("P1A_GUARD_PSI_CPU", 95),
  maxPgProbeMs: num("P1A_GUARD_PG_MS", 2000),
  maxTempC: num("P1A_GUARD_TEMP_C", 85),
  minClockRatio: num("P1A_GUARD_CLOCK_RATIO", 0.6),
  maxRunsPerStepSeconds: num("P1A_GUARD_STEP_SECONDS", 600),
  sandboxMemMb: 1024,
  headroomMb: num("P1A_GUARD_HEADROOM_MB", 2048),
}

const requester = (i: number): PreviewRequester => ({
  subject: `p1a-user-${String(i)}`,
  ip: `203.0.113.${String(10 + (i % 200))}`,
})

function sh(cmd: string, args: string[]): string {
  try {
    return execFileSync(cmd, args, {
      encoding: "utf8",
      timeout: 20_000,
      stdio: ["ignore", "pipe", "ignore"],
    })
  } catch {
    return ""
  }
}
const lines = (text: string): string[] => text.split("\n").filter(Boolean)
const log = (event: Record<string, unknown>): void =>
  appendFileSync(
    path.join(OUT, "events.jsonl"),
    JSON.stringify({ ts: Date.now(), ...event }) + "\n",
  )

// ---------------------------------------------------------------- sampling
interface Sample {
  t: number
  cpuBusy: number
  memAvailMb: number
  swapUsedMb: number
  psiCpu: number
  psiMem: number
  psiIo: number
  load1: number
  procs: number
  runscProcs: number
  loops: number
  pgMs: number
  tempC: number | null
  clockMhz: number | null
}
let prevCpu = cpuTimes()
function cpuTimes(): { busy: number; total: number } {
  const f = (readFileSync("/proc/stat", "utf8").split("\n")[0] ?? "")
    .split(/\s+/)
    .slice(1)
    .map(Number)
  const idle = (f[3] ?? 0) + (f[4] ?? 0)
  const total = f.reduce((a, b) => a + b, 0)
  return { busy: total - idle, total }
}
function psi(file: string): number {
  const m = /avg10=([\d.]+)/.exec(
    readFileSync(`/proc/pressure/${file}`, "utf8").split("\n")[0] ?? "",
  )
  return m ? Number(m[1]) : 0
}
function meminfo(key: string): number {
  const m = new RegExp(`^${key}:\\s+(\\d+) kB`, "m").exec(
    readFileSync("/proc/meminfo", "utf8"),
  )
  return m ? Number(m[1]) / 1024 : 0
}
function windows(): {
  tempC: number | null
  clockMhz: number | null
  max: number
} {
  try {
    const rows = lines(readFileSync(WIN_SAMPLE, "utf8"))
    const row = JSON.parse(rows[rows.length - 1] ?? "{}") as {
      epoch?: number
      tempC?: number
      mhz?: number
      maxMhz?: number
    }
    if (Date.now() / 1000 - (row.epoch ?? 0) > 30) throw new Error("stale")
    return {
      tempC: row.tempC ?? null,
      clockMhz: row.mhz ?? null,
      max: row.maxMhz ?? 0,
    }
  } catch {
    return { tempC: null, clockMhz: null, max: 0 }
  }
}
let latestPgMs = 0
let pgFailures = 0
const samples: Sample[] = []
let abortReason: string | null = null
function takeSample(): Sample {
  const cur = cpuTimes()
  const cpuBusy =
    (100 * (cur.busy - prevCpu.busy)) / Math.max(1, cur.total - prevCpu.total)
  prevCpu = cur
  const w = windows()
  const procs = readdirSync("/proc").filter((d) => /^\d+$/.test(d)).length
  const runscProcs = Number(
    sh("pgrep", ["-c", "-f", "runsc|gvisor_sentry"]).trim() || 0,
  )
  const loops = lines(sh("losetup", ["-a"])).length
  const s: Sample = {
    t: Date.now(),
    cpuBusy,
    memAvailMb: meminfo("MemAvailable"),
    swapUsedMb: meminfo("SwapTotal") - meminfo("SwapFree"),
    psiCpu: psi("cpu"),
    psiMem: psi("memory"),
    psiIo: psi("io"),
    load1: Number(readFileSync("/proc/loadavg", "utf8").split(" ")[0]),
    procs,
    runscProcs,
    loops,
    pgMs: latestPgMs,
    tempC: w.tempC,
    clockMhz: w.clockMhz,
  }
  if (!abortReason) {
    if (s.memAvailMb < GUARD.minMemAvailMb)
      abortReason = `MemAvailable ${s.memAvailMb.toFixed(0)} MB < ${String(GUARD.minMemAvailMb)}`
    else if (s.swapUsedMb > GUARD.maxSwapUsedMb)
      abortReason = `swap used ${s.swapUsedMb.toFixed(0)} MB > ${String(GUARD.maxSwapUsedMb)}`
    else if (s.psiMem > GUARD.maxPsiMemAvg10)
      abortReason = `memory PSI avg10 ${String(s.psiMem)} > ${String(GUARD.maxPsiMemAvg10)}`
    else if (s.psiCpu > GUARD.maxPsiCpuAvg10)
      abortReason = `cpu PSI avg10 ${String(s.psiCpu)} > ${String(GUARD.maxPsiCpuAvg10)}`
    else if (pgFailures >= 3 || latestPgMs > GUARD.maxPgProbeMs)
      abortReason = `PostgreSQL probe unhealthy (failures ${String(pgFailures)}, last ${String(latestPgMs)} ms)`
    else if (s.tempC !== null && s.tempC > GUARD.maxTempC)
      abortReason = `host temperature ${String(s.tempC)} C > ${String(GUARD.maxTempC)}`
    else if (
      s.clockMhz !== null &&
      w.max > 0 &&
      s.clockMhz < GUARD.minClockRatio * w.max
    )
      abortReason = `CPU clock ${String(s.clockMhz)} MHz < ${String(GUARD.minClockRatio)} x max`
    if (abortReason) log({ kind: "abort", reason: abortReason })
  }
  return s
}

// ---------------------------------------------------------------- residue
const RUNSC_ROOT = path.join(PARENT, "runsc")
function residue(db: {
  queueRows: () => Promise<string>
}): Promise<Record<string, unknown>> {
  const listed = sh("runsc", [
    "--root",
    RUNSC_ROOT,
    "list",
    "--format=json",
  ]).trim()
  let containers: number | string = "UNKNOWN"
  try {
    const parsed: unknown = JSON.parse(listed)
    containers =
      parsed === null ? 0 : Array.isArray(parsed) ? parsed.length : "BAD_SHAPE"
  } catch {
    containers = "UNKNOWN"
  }
  return db.queueRows().then((queue) => ({
    containers,
    runscProcs: Number(
      sh("pgrep", ["-c", "-f", "runsc|gvisor_sentry"]).trim() || 0,
    ),
    loops: lines(sh("losetup", ["-a"])).length,
    mountsUnderParent: lines(
      sh("findmnt", ["-rn", "-o", "TARGET,FSTYPE"]),
    ).filter((l) => l.startsWith(PARENT) && !l.includes("null-netns")).length,
    nullNetnsMounts: lines(
      sh("findmnt", ["-rn", "-o", "TARGET,FSTYPE"]),
    ).filter((l) => l.includes("null-netns")).length,
    extraLinks: lines(sh("ip", ["-br", "link"])).filter(
      (l) => !/^(lo|eth0|dummy0|pphdb0)\s/.test(l),
    ).length,
    netns: existsSync("/run/netns") ? readdirSync("/run/netns").length : 0,
    iptablesRules: lines(sh("iptables-save", [])).filter(
      (l) => !/^[#*:]|^COMMIT/.test(l),
    ).length,
    bundleEntries: readdirSync(path.join(PARENT, "bundles")).length,
    leaseEntries: readdirSync(path.join(PARENT, "leases")).length,
    queue,
  }))
}
const RESIDUE_CLEAN = (r: Record<string, unknown>): boolean =>
  r.containers === 0 &&
  r.runscProcs === 0 &&
  r.loops === 0 &&
  r.mountsUnderParent === 0 &&
  r.extraLinks === 0 &&
  r.netns === 0 &&
  r.iptablesRules === 0 &&
  r.bundleEntries === 0 &&
  r.leaseEntries === 0

// ---------------------------------------------------------------- jobs
interface JobRecord {
  step: string
  wave: number
  index: number
  jobId: string
  admissionMs: number
  queueMs: number | null
  execMs: number | null
  e2eMs: number | null
  phases: Record<string, number>
  status: string
  errorCode: string | null
  cacheStatus: string
}
const TERMINAL = new Set(["ready", "failed", "cancelled", "expired"])

async function main(): Promise<void> {
  if (process.getuid?.() !== 0) throw new Error("must run as root")
  mkdirSync(OUT, { recursive: true })
  for (const d of ["bundles", "artifacts", "runsc", "leases"])
    mkdirSync(path.join(PARENT, d), { recursive: true, mode: 0o700 })
  const runId = Date.now().toString(36)
  const dbName = `p1a_${runId}`
  const admin = new Client({ connectionString: ADMIN_URL })
  await admin.connect()
  await admin.query(`CREATE DATABASE ${dbName}`)
  const url = new URL(ADMIN_URL)
  url.pathname = `/${dbName}`
  const database = new PgPoolDatabase({
    connectionString: url.toString(),
    max: 12,
  })
  const probe = new Client({ connectionString: url.toString() })
  await probe.connect()
  const probeTimer = setInterval(() => {
    const t0 = performance.now()
    probe.query("SELECT 1").then(
      () => {
        latestPgMs = performance.now() - t0
        pgFailures = 0
      },
      () => {
        pgFailures += 1
      },
    )
  }, 1000)
  const sampler = setInterval(() => {
    const s = takeSample()
    samples.push(s)
    appendFileSync(path.join(OUT, "samples.jsonl"), JSON.stringify(s) + "\n")
  }, 1000)
  const queueRows = async (): Promise<string> => {
    const r = await database.query<{ status: string; count: string }>(
      "SELECT status, count(*)::text AS count FROM peephole_preview_queue GROUP BY status",
    )
    return (
      r.rows.map((row) => `${row.status}=${row.count}`).join(",") || "empty"
    )
  }
  const dbq = { queueRows }
  try {
    await applyPostgresMigrations(database)
    const composition = composePostgresControlPlane({
      database,
      planResolver: { resolve: async () => PRODUCTION_SMOKE_BUILD_PLAN },
      artifactSigner: new HmacPreviewArtifactSigner(
        "peephole.run",
        "p1a-test-signing-secret-with-at-least-32-bytes",
      ),
      controlPlane: { runnerVersion: "runner-v1" },
      // Test-only admission headroom so the rate limiter does not shape the load.
      quota: {
        perUser: 10_000,
        perIp: 10_000,
        perUserRepository: 10_000,
        windowMs: 60_000,
      },
    })
    const diskManager = new LoopbackSandboxDiskManager({
      bundlesRootDir: path.join(PARENT, "bundles"),
      hardLimitBytes: DEFAULT_SANDBOX_DISK_LIMIT_BYTES,
      minimumHostReserveBytes: DEFAULT_HOST_DISK_RESERVE_BYTES,
    })
    const networkProvisioner = new VethNatNetworkProvisioner({
      leaseManager: new NetworkLeaseManager({
        leaseDir: path.join(PARENT, "leases"),
      }),
      activityRegistry: new NetworkAllocationRegistry(),
    })
    const worker = composeProductionWorker(composition.controlPlane, {
      baseRootfsImage: ROOTFS,
      bundlesRootDir: path.join(PARENT, "bundles"),
      runscRootDir: RUNSC_ROOT,
      artifactStorageDir: path.join(PARENT, "artifacts"),
      diskManager,
      networkProvisioner,
    })
    const control = composition.controlPlane
    log({
      kind: "start",
      runId,
      steps: STEPS,
      guard: GUARD,
      fixture: PRODUCTION_SMOKE_REPOSITORY,
    })
    const before = await residue(dbq)
    log({ kind: "residue-before-all", ...before })
    if (!RESIDUE_CLEAN(before))
      throw new Error("host is not clean before the run")

    const allJobs: JobRecord[] = []
    let jobSeq = 0
    for (const step of STEPS) {
      const name = `W${String(step.workers)}xR${String(step.requests)}`
      const memAvail = meminfo("MemAvailable")
      const need = step.workers * GUARD.sandboxMemMb + GUARD.headroomMb
      if (abortReason || memAvail < need) {
        log({
          kind: "step-skipped",
          step: name,
          reason:
            abortReason ??
            `predicted ${String(need)} MB > MemAvailable ${memAvail.toFixed(0)} MB`,
        })
        break
      }
      const stepStart = Date.now()
      const stepSamplesFrom = samples.length
      const stop = new AbortController()
      const errors: string[] = []
      const loops = Array.from(
        { length: step.workers },
        (_u, i) =>
          new PreviewWorkerLoop(composition.queue, worker, {
            workerId: `p1a-${name}-${String(i)}`,
            onError: (e) => errors.push(String(e).slice(0, 200)),
          }),
      ).map((loop) => loop.runUntilStopped(stop.signal))
      const stepJobs: JobRecord[] = []
      for (let wave = 0; wave < step.waves && !abortReason; wave++) {
        // Cold: every request misses the artifact cache and runs the full pipeline.
        await database.query("DELETE FROM peephole_preview_artifacts")
        const waveStart = Date.now()
        const results = await Promise.all(
          Array.from({ length: step.requests }, async (_u, index) => {
            const who = requester(jobSeq++)
            const t0 = Date.now()
            const created = await control.create(
              {
                repository: PRODUCTION_SMOKE_BUILD_PLAN.repository,
                contractVersion: "static-v1",
              },
              `p1a-${runId}-${name}-${String(wave)}-${String(index)}`,
              who,
            )
            const tCreated = Date.now()
            const seen: Record<string, number> = {}
            let job: PreviewJob = created.job
            const deadline = tCreated + GUARD.maxRunsPerStepSeconds * 1000
            while (!TERMINAL.has(job.status) && Date.now() < deadline) {
              seen[job.status] ??= Date.now()
              await sleep(200)
              job = await control.get(created.job.id, who)
            }
            seen[job.status] ??= Date.now()
            const tDone = Date.now()
            const firstRun = [
              "fetching",
              "installing",
              "building",
              "publishing",
              "ready",
              "failed",
            ]
              .map((s) => seen[s])
              .filter((v): v is number => v !== undefined)
              .sort((a, b) => a - b)[0]
            const record: JobRecord = {
              step: name,
              wave,
              index,
              jobId: created.job.id,
              admissionMs: tCreated - t0,
              queueMs: firstRun === undefined ? null : firstRun - tCreated,
              execMs: firstRun === undefined ? null : tDone - firstRun,
              e2eMs: tDone - t0,
              phases: seen,
              status: job.status,
              errorCode: job.errorCode ?? null,
              cacheStatus: created.job.cacheStatus,
            }
            log({
              kind: "job",
              ...record,
              phases: Object.fromEntries(
                Object.entries(seen).map(([k, v]) => [k, v - t0]),
              ),
            })
            return record
          }),
        )
        stepJobs.push(...results)
        log({
          kind: "wave",
          step: name,
          wave,
          makespanMs: Date.now() - waveStart,
          requests: step.requests,
          running: Math.min(step.requests, step.workers),
        })
      }
      stop.abort()
      await Promise.all(loops)
      allJobs.push(...stepJobs)
      const artifactsDir = path.join(PARENT, "artifacts")
      const artifactCount = readdirSync(artifactsDir).length
      const fsStat = statfsSync(PARENT)
      // settle, then verify the host returned to its pre-step state
      let after = await residue(dbq)
      for (let i = 0; i < 30 && !RESIDUE_CLEAN(after); i++) {
        await sleep(1000)
        after = await residue(dbq)
      }
      const win = samples.slice(stepSamplesFrom)
      const agg = (
        f: (s: Sample) => number,
        mode: "max" | "min" | "avg",
      ): number =>
        win.length === 0
          ? NaN
          : mode === "max"
            ? Math.max(...win.map(f))
            : mode === "min"
              ? Math.min(...win.map(f))
              : win.map(f).reduce((a, b) => a + b, 0) / win.length
      log({
        kind: "step",
        step: name,
        workers: step.workers,
        requests: step.requests,
        waves: step.waves,
        jobs: stepJobs.length,
        failed: stepJobs.filter((j) => j.status !== "ready").length,
        seconds: (Date.now() - stepStart) / 1000,
        workerErrors: errors.length,
        artifactsKept: artifactCount,
        hostFreeGb: (fsStat.bavail * fsStat.bsize) / 2 ** 30,
        cpuBusyAvg: agg((s) => s.cpuBusy, "avg"),
        cpuBusyMax: agg((s) => s.cpuBusy, "max"),
        memAvailMinMb: agg((s) => s.memAvailMb, "min"),
        swapUsedMaxMb: agg((s) => s.swapUsedMb, "max"),
        psiCpuMax: agg((s) => s.psiCpu, "max"),
        psiMemMax: agg((s) => s.psiMem, "max"),
        psiIoMax: agg((s) => s.psiIo, "max"),
        load1Max: agg((s) => s.load1, "max"),
        procsMax: agg((s) => s.procs, "max"),
        runscProcsMax: agg((s) => s.runscProcs, "max"),
        loopsMax: agg((s) => s.loops, "max"),
        pgMsMax: agg((s) => s.pgMs, "max"),
        tempMaxC: win.some((s) => s.tempC !== null)
          ? agg((s) => s.tempC ?? 0, "max")
          : null,
        clockMinMhz: win.some((s) => s.clockMhz !== null)
          ? agg((s) => s.clockMhz ?? 1e9, "min")
          : null,
        residueAfter: after,
        residueClean: RESIDUE_CLEAN(after),
        errors: errors.slice(0, 3),
      })
      await rm(artifactsDir, { recursive: true, force: true })
      mkdirSync(artifactsDir, { recursive: true, mode: 0o700 })
      if (stepJobs.some((j) => j.status !== "ready"))
        abortReason ??= `step ${name} had failed jobs`
      if (!RESIDUE_CLEAN(after)) abortReason ??= `step ${name} left residue`
      if (abortReason) break
      await sleep(10_000) // cool-down between steps
    }
    // Warm path: one cold job populates the cache, then sequential cache-hit admissions.
    if (!abortReason) {
      await database.query("DELETE FROM peephole_preview_artifacts")
      const stop = new AbortController()
      const loop = new PreviewWorkerLoop(composition.queue, worker, {
        workerId: "p1a-warm",
        onError: () => undefined,
      }).runUntilStopped(stop.signal)
      const who = requester(9000)
      const first = await control.create(
        {
          repository: PRODUCTION_SMOKE_BUILD_PLAN.repository,
          contractVersion: "static-v1",
        },
        `p1a-${runId}-warm-seed`,
        who,
      )
      let job: PreviewJob = first.job
      while (!TERMINAL.has(job.status)) {
        await sleep(200)
        job = await control.get(first.job.id, who)
      }
      const hits: number[] = []
      for (let i = 0; i < 20; i++) {
        const t0 = performance.now()
        const r = await control.create(
          {
            repository: PRODUCTION_SMOKE_BUILD_PLAN.repository,
            contractVersion: "static-v1",
          },
          `p1a-${runId}-warm-${String(i)}`,
          requester(9001 + i),
        )
        hits.push(performance.now() - t0)
        if (r.job.cacheStatus !== "hit") log({ kind: "warm-miss", i })
      }
      stop.abort()
      await loop
      log({ kind: "warm", seedStatus: job.status, admissionMs: hits })
    }
    const final = await residue(dbq)
    log({
      kind: "residue-final",
      ...final,
      clean: RESIDUE_CLEAN(final),
      abortReason,
    })
    writeFileSync(path.join(OUT, "jobs.json"), JSON.stringify(allJobs, null, 1))
  } finally {
    clearInterval(sampler)
    clearInterval(probeTimer)
    await probe.end().catch(() => undefined)
    await database.close().catch(() => undefined)
    await admin
      .query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`)
      .catch(() => undefined)
    await admin.end().catch(() => undefined)
    log({ kind: "end", abortReason })
  }
}

main().then(
  () => process.exit(0),
  (error: unknown) => {
    log({ kind: "fatal", error: String(error).slice(0, 400) })
    process.stderr.write(`P1A fatal: ${String(error).slice(0, 400)}\n`)
    process.exit(1)
  },
)
