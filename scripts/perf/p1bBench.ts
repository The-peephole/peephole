/**
 * P1B instrumented static-pipeline benchmark (measurement only; no product
 * code or concurrency policy is changed).
 *
 * Two worker compositions are benchmarked under identical load:
 *  - "stock": composeProductionWorker(...) exactly as production composes it;
 *  - "instr": the same product classes assembled by hand with timing
 *    decorators around every port, a timing ProcessRunner shared by the disk
 *    manager / provisioner / network provisioner / runsc runners, and an
 *    AsyncLocalStorage job context. Comparing the two measures the
 *    instrumentation overhead.
 * Plan syntax (P1B_PLAN): `mode:W:R[:label]` comma-separated, mode = stock|instr.
 * See docs/P1B_BOTTLENECK_ANALYSIS.md. Requires root on a dedicated test host.
 */
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { AsyncLocalStorage } from "node:async_hooks"
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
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
import { GVisorSandboxProvisioner } from "../../services/preview-worker/gvisor/gvisorSandboxProvisioner"
import { NetworkAllocationRegistry } from "../../services/preview-worker/gvisor/networkAllocationRegistry"
import { VethNatNetworkProvisioner } from "../../services/preview-worker/gvisor/networkNamespace"
import { NodeProcessRunner } from "../../services/preview-worker/gvisor/nodeProcessRunner"
import type {
  ProcessRunOptions,
  ProcessRunResult,
  ProcessRunner,
} from "../../services/preview-worker/gvisor/processRunner"
import { RunscCommandRunner } from "../../services/preview-worker/gvisor/runscCommandRunner"
import {
  DEFAULT_HOST_DISK_RESERVE_BYTES,
  DEFAULT_SANDBOX_DISK_LIMIT_BYTES,
  LoopbackSandboxDiskManager,
} from "../../services/preview-worker/gvisor/sandboxDisk"
import { NetworkLeaseManager } from "../../services/preview-worker/gvisor/subnetAllocator"
import { ArchiveByteStore } from "../../services/preview-worker/local/archiveByteStore"
import { ExtractionState } from "../../services/preview-worker/local/extractionState"
import { GitHubCommitArchiveFetcher } from "../../services/preview-worker/local/githubCommitArchiveFetcher"
import { LocalArtifactPublisher } from "../../services/preview-worker/local/localArtifactPublisher"
import { LocalOutputLocationRegistry } from "../../services/preview-worker/local/localOutputLocationRegistry"
import { LocalOutputResolver } from "../../services/preview-worker/local/localOutputResolver"
import { NpmBuildExecutor } from "../../services/preview-worker/local/npmBuildExecutor"
import { NpmDependencyInstaller } from "../../services/preview-worker/local/npmDependencyInstaller"
import type {
  ArtifactPublisher,
  BuildExecutor,
  DependencyInstaller,
  OutputResolver,
  PreviewWorkspace,
  SandboxProvisioner,
  SourceArchiveFetcher,
} from "../../services/preview-worker/ports"
import { PreviewJobWorker } from "../../services/preview-worker/worker"
import { PreviewWorkerLoop } from "../../services/preview-worker/workerLoop"
import type { PreviewJob, PreviewRequester } from "../../types/preview"
import { PRODUCTION_SMOKE_BUILD_PLAN } from "../production-smoke/fixture"

const env = process.env
const need = (name: string): string => {
  const v = env[name]
  if (!v) throw new Error(`${name} is required`)
  return v
}
const num = (name: string, fallback: number): number =>
  env[name] ? Number(env[name]) : fallback

const PARENT = need("P1B_PARENT")
const ROOTFS = need("P1B_ROOTFS")
const OUT = need("P1B_OUT")
const ADMIN_URL = need("P1B_PG_ADMIN_URL") // never printed
const DISK = env.P1B_DISK ?? "sdd"
const PLAN = (need("P1B_PLAN") || "").split(",").map((spec) => {
  const [mode, w, r, label] = spec.split(":")
  return {
    mode: mode === "instr" ? ("instr" as const) : ("stock" as const),
    workers: Number(w ?? 1),
    requests: Number(r ?? 1),
    label: label ?? "",
  }
})
const REST_SECONDS = num("P1B_REST_SECONDS", 20)
const POLICY = env.P1B_POLICY === "1"
const GUARD = {
  minMemAvailMb: num("P1B_GUARD_MIN_MEM_MB", 1500),
  maxSwapUsedMb: num("P1B_GUARD_MAX_SWAP_MB", 1024),
  maxPsiMem: num("P1B_GUARD_PSI_MEM", 20),
  maxPsiCpu: num("P1B_GUARD_PSI_CPU", 95),
  maxPgMs: num("P1B_GUARD_PG_MS", 2000),
  maxConditionSeconds: num("P1B_GUARD_CONDITION_SECONDS", 300),
  maxIdleLoad1: num("P1B_GUARD_IDLE_LOAD1", 0.8),
  sandboxMemMb: 1024,
  headroomMb: num("P1B_GUARD_HEADROOM_MB", 2048),
}

const sh = (cmd: string, args: string[]): string => {
  try {
    return execFileSync(cmd, args, {
      encoding: "utf8",
      timeout: 30_000,
      stdio: ["ignore", "pipe", "ignore"],
    })
  } catch {
    return ""
  }
}
const lines = (t: string): string[] => t.split("\n").filter(Boolean)
const log = (event: Record<string, unknown>): void =>
  appendFileSync(
    path.join(OUT, "events.jsonl"),
    JSON.stringify({ ts: Date.now(), ...event }) + "\n",
  )

// ------------------------------------------------------------ host sampling
interface HostSample {
  t: number
  cpuBusy: number
  iowait: number
  diskWriteMBs: number
  diskReadMBs: number
  diskUtil: number
  netRxMBs: number
  memAvailMb: number
  swapUsedMb: number
  psiCpu: number
  psiMem: number
  psiIo: number
  load1: number
  runscProcs: number
  sandboxMemMb: number
  sandboxes: number
  allowed: string
  pgMs: number
  nodeCores: number
  nodeMainCores: number
  nodeBusyThreads: number
  dirtyMb: number
  writebackMb: number
}
interface Raw {
  t: number
  cpu: number[]
  sectorsR: number
  sectorsW: number
  ioMs: number
  rx: number
}
function rawCounters(): Raw {
  const cpu = (readFileSync("/proc/stat", "utf8").split("\n")[0] ?? "")
    .split(/\s+/)
    .slice(1)
    .map(Number)
  const disk = lines(readFileSync("/proc/diskstats", "utf8"))
    .map((l) => l.trim().split(/\s+/))
    .find((f) => f[2] === DISK)
  const net = lines(readFileSync("/proc/net/dev", "utf8")).find((l) =>
    l.trim().startsWith("eth0:"),
  )
  return {
    t: Date.now(),
    cpu,
    sectorsR: Number(disk?.[5] ?? 0),
    sectorsW: Number(disk?.[9] ?? 0),
    ioMs: Number(disk?.[12] ?? 0),
    rx: Number((net ?? "").split(/\s+/).filter(Boolean)[1] ?? 0),
  }
}
const meminfo = (key: string): number => {
  const m = new RegExp(`^${key}:\\s+(\\d+) kB`, "m").exec(
    readFileSync("/proc/meminfo", "utf8"),
  )
  return m ? Number(m[1]) / 1024 : 0
}
const psi = (f: string): number => {
  const m = /avg10=([\d.]+)/.exec(
    readFileSync(`/proc/pressure/${f}`, "utf8").split("\n")[0] ?? "",
  )
  return m ? Number(m[1]) : 0
}
const TICKS = 100
let prevTicks = new Map<string, number>()
function nodeThreadTicks(): Map<string, number> {
  const out = new Map<string, number>()
  for (const tid of readdirSync("/proc/self/task"))
    try {
      const raw = readFileSync(`/proc/self/task/${tid}/stat`, "utf8")
      const f = raw.slice(raw.lastIndexOf(")") + 2).split(" ")
      out.set(tid, Number(f[11] ?? 0) + Number(f[12] ?? 0))
    } catch {
      /* thread exited */
    }
  return out
}
let prevRaw = rawCounters()
let latestPgMs = 0
let pgFailures = 0
let abortReason: string | null = null
const samples: HostSample[] = []
/** Returns null for a timer catch-up callback (< 100 ms after the previous
 * sample): rates over such a tiny interval are meaningless (a blocked event
 * loop fires queued timers back to back). The counters are not advanced, so
 * the next sample covers the whole gap. */
function takeSample(): HostSample | null {
  const cur = rawCounters()
  if (cur.t - prevRaw.t < 100) return null
  const dt = (cur.t - prevRaw.t) / 1000
  const d = cur.cpu.map((v, i) => v - (prevRaw.cpu[i] ?? 0))
  const total = Math.max(
    1,
    d.reduce((a, b) => a + b, 0),
  )
  const idle = (d[3] ?? 0) + (d[4] ?? 0)
  const s: HostSample = {
    t: cur.t,
    cpuBusy: (100 * (total - idle)) / total,
    iowait: (100 * (d[4] ?? 0)) / total,
    diskWriteMBs: ((cur.sectorsW - prevRaw.sectorsW) * 512) / 2 ** 20 / dt,
    diskReadMBs: ((cur.sectorsR - prevRaw.sectorsR) * 512) / 2 ** 20 / dt,
    diskUtil: Math.min(100, (100 * (cur.ioMs - prevRaw.ioMs)) / (dt * 1000)),
    netRxMBs: (cur.rx - prevRaw.rx) / 2 ** 20 / dt,
    memAvailMb: meminfo("MemAvailable"),
    swapUsedMb: meminfo("SwapTotal") - meminfo("SwapFree"),
    psiCpu: psi("cpu"),
    psiMem: psi("memory"),
    psiIo: psi("io"),
    load1: Number(readFileSync("/proc/loadavg", "utf8").split(" ")[0]),
    runscProcs: 0,
    sandboxMemMb: 0,
    sandboxes: 0,
    allowed: "",
    pgMs: latestPgMs,
    nodeCores: 0,
    nodeMainCores: 0,
    nodeBusyThreads: 0,
    dirtyMb: meminfo("Dirty"),
    writebackMb: meminfo("Writeback"),
  }
  const ticks = nodeThreadTicks()
  let tot = 0
  let busy = 0
  for (const [tid, v] of ticks) {
    const delta = v - (prevTicks.get(tid) ?? v)
    tot += delta
    if (delta / (dt * TICKS) > 0.1) busy += 1
    if (tid === String(process.pid)) s.nodeMainCores = delta / (dt * TICKS)
  }
  s.nodeCores = tot / (dt * TICKS)
  s.nodeBusyThreads = busy
  prevTicks = ticks
  prevRaw = cur
  return s
}
// slower (1 s) probes that spawn processes / walk cgroups
function slowProbe(s: HostSample): void {
  const pids = lines(sh("pgrep", ["-f", "runsc|gvisor_sentry"]))
  s.runscProcs = pids.length
  const allowed = new Set<string>()
  if (env.P1B_AFFINITY_PROBE === "1")
    for (const pid of pids.slice(0, 40))
      try {
        const m = /Cpus_allowed_list:\s+(\S+)/.exec(
          readFileSync(`/proc/${pid}/status`, "utf8"),
        )
        if (m?.[1]) allowed.add(m[1])
      } catch {
        /* process exited */
      }
  s.allowed = [...allowed].join("|")
  let mem = 0
  let count = 0
  for (const dir of readdirSync("/sys/fs/cgroup"))
    if (/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}-[0-9a-f]{8}$/.test(dir))
      try {
        mem +=
          Number(readFileSync(`/sys/fs/cgroup/${dir}/memory.current`, "utf8")) /
          2 ** 20
        count += 1
      } catch {
        /* gone */
      }
  s.sandboxMemMb = mem
  s.sandboxes = count
}
function evaluateGuards(s: HostSample): void {
  if (abortReason) return
  if (s.memAvailMb < GUARD.minMemAvailMb)
    abortReason = `MemAvailable ${s.memAvailMb.toFixed(0)} MB < ${String(GUARD.minMemAvailMb)}`
  else if (s.swapUsedMb > GUARD.maxSwapUsedMb)
    abortReason = `swap used ${s.swapUsedMb.toFixed(0)} MB`
  else if (s.psiMem > GUARD.maxPsiMem)
    abortReason = `memory PSI ${String(s.psiMem)}`
  else if (s.psiCpu > GUARD.maxPsiCpu)
    abortReason = `cpu PSI ${String(s.psiCpu)}`
  else if (pgFailures >= 3 || latestPgMs > GUARD.maxPgMs)
    abortReason = `PostgreSQL probe unhealthy (${String(latestPgMs)} ms, ${String(pgFailures)} failures)`
  if (abortReason) log({ kind: "abort", reason: abortReason })
}

// ------------------------------------------------------------ timing capture
interface Seg {
  job: string
  seg: string
  t0: number
  t1: number
}
interface Cmd {
  job: string
  cmd: string
  t0: number
  t1: number
  rc: number | null
}
let segs: Seg[] = []
let allocationErrors: string[] = []
let cmds: Cmd[] = []
const jobContext = new AsyncLocalStorage<string>()
async function timed<T>(seg: string, fn: () => Promise<T>): Promise<T> {
  const t0 = Date.now()
  try {
    return await fn()
  } finally {
    segs.push({ job: jobContext.getStore() ?? "-", seg, t0, t1: Date.now() })
  }
}
function commandLabel(command: string, args: string[]): string {
  const base = path.basename(command)
  if (base === "runsc") {
    const verb = args.find((a) =>
      ["run", "kill", "delete", "list", "state"].includes(a),
    )
    return `runsc:${verb ?? "?"}`
  }
  if (base === "ip" || base === "iptables" || base === "ip6tables")
    return `${base}:${args
      .filter((a) => !a.startsWith("-"))
      .slice(0, 2)
      .join(" ")}`
  return base
}
class TimingProcessRunner implements ProcessRunner {
  private readonly inner = new NodeProcessRunner()
  async run(
    command: string,
    args: string[],
    options: ProcessRunOptions,
  ): Promise<ProcessRunResult> {
    const t0 = Date.now()
    let rc: number | null = null
    try {
      const result = await this.inner.run(command, args, options)
      rc = result.exitCode
      return result
    } finally {
      cmds.push({
        job: jobContext.getStore() ?? "-",
        cmd: commandLabel(command, args),
        t0,
        t1: Date.now(),
        rc,
      })
    }
  }
}

// ------------------------------------------------------------ job bookkeeping
const requester = (i: number): PreviewRequester => ({
  subject: `p1b-user-${String(i)}`,
  ip: `203.0.113.${String(10 + (i % 200))}`,
})
const TERMINAL = new Set(["ready", "failed", "cancelled", "expired"])
const REPO = PRODUCTION_SMOKE_BUILD_PLAN.repository
const RUNSC_ROOT = path.join(PARENT, "runsc")
const quantiles = (xs: number[]): number[] => {
  const a = [...xs].sort((x, y) => x - y)
  return a.length
    ? [a[0] ?? 0, a[Math.floor(a.length / 2)] ?? 0, a[a.length - 1] ?? 0]
    : []
}

/** sha256 over the sorted (relative path, file sha256) list of a published artifact. */
function artifactDigest(dir: string): string {
  const entries: string[] = []
  const walk = (current: string): void => {
    for (const d of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, d.name)
      if (d.isDirectory()) walk(full)
      else if (d.isFile())
        entries.push(
          `${path.relative(dir, full)}:${createHash("sha256").update(readFileSync(full)).digest("hex")}`,
        )
    }
  }
  try {
    walk(dir)
  } catch {
    return "UNREADABLE"
  }
  return createHash("sha256").update(entries.sort().join("\n")).digest("hex")
}

function residueNow(): Record<string, unknown> {
  const listed = sh("runsc", [
    "--root",
    RUNSC_ROOT,
    "list",
    "--format=json",
  ]).trim()
  let containers: number | string
  try {
    const p: unknown = JSON.parse(listed)
    containers = p === null ? 0 : Array.isArray(p) ? p.length : "BAD_SHAPE"
  } catch {
    containers = "UNKNOWN"
  }
  return {
    containers,
    runscProcs: lines(sh("pgrep", ["-f", "runsc|gvisor_sentry"])).length,
    loops: lines(sh("losetup", ["-a"])).length,
    extraLinks: lines(sh("ip", ["-br", "link"])).filter(
      (l) => !/^(lo|eth0|dummy0|pphdb0)\s/.test(l),
    ).length,
    netns: existsSync("/run/netns") ? readdirSync("/run/netns").length : 0,
    iptablesRules: lines(sh("iptables-save", [])).filter(
      (l) => !/^[#*:]|^COMMIT/.test(l),
    ).length,
    bundles: readdirSync(path.join(PARENT, "bundles")).length,
    leases: readdirSync(path.join(PARENT, "leases")).length,
    mountsUnderParent: lines(sh("findmnt", ["-rn", "-o", "TARGET"])).filter(
      (l) => l.startsWith(PARENT) && !l.includes("null-netns"),
    ).length,
  }
}
const clean = (r: Record<string, unknown>): boolean =>
  r.containers === 0 &&
  r.runscProcs === 0 &&
  r.loops === 0 &&
  r.extraLinks === 0 &&
  r.netns === 0 &&
  r.iptablesRules === 0 &&
  r.bundles === 0 &&
  r.leases === 0 &&
  r.mountsUnderParent === 0

function networkProbe(): Record<string, unknown> {
  const fmt =
    "%{time_namelookup} %{time_connect} %{time_starttransfer} %{time_total} %{size_download} %{http_code}"
  const probe = (url: string): string =>
    sh("curl", [
      "-sS",
      "-L",
      "-o",
      "/dev/null",
      "-m",
      "30",
      "-w",
      fmt,
      url,
    ]).trim()
  return {
    codeload: probe(
      `https://codeload.github.com/${REPO.owner}/${REPO.name}/tar.gz/${REPO.commitSha}`,
    ),
    registry: probe("https://registry.npmjs.org/yallist"),
    fields: "dns connect ttfb total bytes http",
  }
}

// ------------------------------------------------------------ main
async function main(): Promise<void> {
  if (process.getuid?.() !== 0) throw new Error("must run as root")
  mkdirSync(OUT, { recursive: true })
  for (const d of ["bundles", "artifacts", "runsc", "leases"])
    mkdirSync(path.join(PARENT, d), { recursive: true, mode: 0o700 })
  const runId = Date.now().toString(36)
  const dbName = `p1b_${runId}`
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
  const pgTimer = setInterval(() => {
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
  let tick = 0
  const sampler = setInterval(() => {
    const s = takeSample()
    if (!s) return
    if (tick++ % 4 === 0) slowProbe(s)
    else {
      const last = samples[samples.length - 1]
      if (last) {
        s.runscProcs = last.runscProcs
        s.sandboxMemMb = last.sandboxMemMb
        s.sandboxes = last.sandboxes
        s.allowed = last.allowed
      }
    }
    evaluateGuards(s)
    samples.push(s)
  }, 250)

  const diskManagerFor = (runner?: ProcessRunner) =>
    new LoopbackSandboxDiskManager({
      bundlesRootDir: path.join(PARENT, "bundles"),
      hardLimitBytes: DEFAULT_SANDBOX_DISK_LIMIT_BYTES,
      minimumHostReserveBytes: DEFAULT_HOST_DISK_RESERVE_BYTES,
      processRunner: runner,
    })

  try {
    await applyPostgresMigrations(database)
    const composition = composePostgresControlPlane({
      database,
      planResolver: { resolve: async () => PRODUCTION_SMOKE_BUILD_PLAN },
      artifactSigner: new HmacPreviewArtifactSigner(
        "peephole.run",
        "p1b-test-signing-secret-with-at-least-32-bytes",
      ),
      controlPlane: { runnerVersion: "runner-v1" },
      quota: {
        perUser: 10_000,
        perIp: 10_000,
        perUserRepository: 10_000,
        windowMs: 60_000,
      },
    })
    const control = composition.controlPlane
    // Label "distinct": every request is admitted by a control plane with its own runner
    // version, so each gets a different cache key (same build content, no cache sharing).
    // Used as the no-reuse control for the worker-side cache recheck.
    const distinctControls = new Map<number, typeof control>()
    const admissionControl = (spec: { label: string }, index: number) => {
      if (spec.label !== "distinct") return control
      let existing = distinctControls.get(index)
      if (!existing) {
        existing = composePostgresControlPlane({
          database,
          planResolver: { resolve: async () => PRODUCTION_SMOKE_BUILD_PLAN },
          artifactSigner: new HmacPreviewArtifactSigner(
            "peephole.run",
            "p1b-test-signing-secret-with-at-least-32-bytes",
          ),
          controlPlane: { runnerVersion: `runner-d${String(index)}` },
          quota: {
            perUser: 10_000,
            perIp: 10_000,
            perUserRepository: 10_000,
            windowMs: 60_000,
          },
        }).controlPlane
        distinctControls.set(index, existing)
      }
      return existing
    }
    log({
      kind: "start",
      runId,
      plan: PLAN,
      guard: GUARD,
      affinity: sh("taskset", ["-p", String(process.pid)]).trim(),
      node: process.version,
    })

    const buildWorker = (mode: "stock" | "instr"): PreviewJobWorker => {
      const leaseManager = new NetworkLeaseManager({
        leaseDir: path.join(PARENT, "leases"),
      })
      if (mode === "stock") {
        return composeProductionWorker(control, {
          baseRootfsImage: ROOTFS,
          bundlesRootDir: path.join(PARENT, "bundles"),
          runscRootDir: RUNSC_ROOT,
          artifactStorageDir: path.join(PARENT, "artifacts"),
          diskManager: diskManagerFor(),
          networkProvisioner: new VethNatNetworkProvisioner({
            leaseManager,
            activityRegistry: new NetworkAllocationRegistry(),
          }),
        })
      }
      const runner = new TimingProcessRunner()
      const byteStore = new ArchiveByteStore()
      class TimedExtraction extends ExtractionState {
        override async ensureExtracted(
          ...args: Parameters<ExtractionState["ensureExtracted"]>
        ): Promise<void> {
          const t0 = Date.now()
          await super.ensureExtracted(...args)
          const t1 = Date.now()
          if (t1 - t0 > 0)
            segs.push({
              job: jobContext.getStore() ?? "-",
              seg: "extract",
              t0,
              t1,
            })
        }
      }
      const extraction = new TimedExtraction()
      const locations = new LocalOutputLocationRegistry()
      const sandboxInner = new GVisorSandboxProvisioner({
        baseRootfsImage: ROOTFS,
        bundlesRootDir: path.join(PARENT, "bundles"),
        runscRootDir: RUNSC_ROOT,
        processRunner: runner,
        diskManager: diskManagerFor(runner),
        networkProvisioner: new VethNatNetworkProvisioner({
          leaseManager,
          activityRegistry: new NetworkAllocationRegistry(),
          processRunner: runner,
        }),
      })
      const sandbox: SandboxProvisioner = {
        allocate: async (jobId) => {
          const ws = await timed("allocate", () =>
            sandboxInner.allocate(jobId),
          ).catch((error: unknown) => {
            // The worker reduces any allocation failure to RUNNER_UNAVAILABLE and drops
            // the message; keep a bounded, secret-free copy for diagnosis.
            const text =
              error instanceof Error
                ? `${error.name}: ${error.message}`
                : String(error)
            allocationErrors.push(text.slice(0, 300))
            if (error instanceof AggregateError)
              for (const inner of error.errors.slice(0, 3))
                allocationErrors.push(`  inner: ${String(inner).slice(0, 200)}`)
            throw error
          })
          const originalDestroy = ws.destroy.bind(ws)
          ws.destroy = () =>
            jobContext.run(jobId, () => timed("destroy", originalDestroy))
          return ws as PreviewWorkspace
        },
      }
      const fetcherInner = new GitHubCommitArchiveFetcher(byteStore)
      const fetcher: SourceArchiveFetcher = {
        fetch: (repo, signal) =>
          timed("fetch", () => fetcherInner.fetch(repo, signal)),
      }
      const installRunner = new RunscCommandRunner({
        network: "sandbox",
        runscRootDir: RUNSC_ROOT,
        processRunner: runner,
      })
      const buildRunner = new RunscCommandRunner({
        network: "none",
        runscRootDir: RUNSC_ROOT,
        processRunner: runner,
      })
      const installerInner = new NpmDependencyInstaller(
        byteStore,
        extraction,
        installRunner,
      )
      const installer: DependencyInstaller = {
        install: (w, a, p, s) =>
          timed("install_total", () => installerInner.install(w, a, p, s)),
      }
      const builderInner = new NpmBuildExecutor(buildRunner)
      const builder: BuildExecutor = {
        build: (w, p, s) =>
          timed("build_total", () => builderInner.build(w, p, s)),
      }
      const resolverInner = new LocalOutputResolver(
        byteStore,
        extraction,
        locations,
      )
      const resolver: OutputResolver = {
        resolve: (w, p, s) =>
          timed("resolve", () => resolverInner.resolve(w, p, s)),
      }
      const publisherInner = new LocalArtifactPublisher(locations, {
        storageDir: path.join(PARENT, "artifacts"),
      })
      const publisher: ArtifactPublisher = {
        publish: (id, o, s) =>
          timed("publish", () => publisherInner.publish(id, o, s)),
      }
      return new PreviewJobWorker(
        control,
        fetcher,
        sandbox,
        installer,
        builder,
        resolver,
        publisher,
        {
          cleanup: (job) => {
            byteStore.delete(job.repository.commitSha)
            extraction.delete(job.jobId)
            locations.delete(job.jobId)
          },
        },
      )
    }

    const before = residueNow()
    log({ kind: "residue-before-all", ...before })
    if (!clean(before)) throw new Error("host is not clean before the run")
    let seq = 0
    let order = 0

    const runCondition = async (
      spec: (typeof PLAN)[number],
      truncate = true,
    ): Promise<void> => {
      order += 1
      if (abortReason) return
      const need = spec.workers * GUARD.sandboxMemMb + GUARD.headroomMb
      if (meminfo("MemAvailable") < need) {
        log({ kind: "condition-skipped", spec, reason: "predicted memory" })
        return
      }
      // host idle gate: wait (bounded) for load to settle before measuring
      for (
        let i = 0;
        i < 90 &&
        Number(readFileSync("/proc/loadavg", "utf8").split(" ")[0]) >
          GUARD.maxIdleLoad1;
        i++
      )
        await sleep(1000)
      const idleLoad = Number(
        readFileSync("/proc/loadavg", "utf8").split(" ")[0],
      )
      const net = networkProbe()
      const name = `${spec.mode}-W${String(spec.workers)}xR${String(spec.requests)}${spec.label ? `-${spec.label}` : ""}`
      segs = []
      cmds = []
      allocationErrors = []
      const fromSample = samples.length
      const worker = buildWorker(spec.mode)
      const stop = new AbortController()
      const errors: string[] = []
      const executor = {
        run: (
          job: Parameters<PreviewJobWorker["run"]>[0],
          options?: Parameters<PreviewJobWorker["run"]>[1],
        ) =>
          jobContext.run(job.jobId, () =>
            spec.mode === "instr"
              ? timed("worker_run", () => worker.run(job, options))
              : worker.run(job, options),
          ),
      }
      const loops = Array.from({ length: spec.workers }, (_u, i) =>
        new PreviewWorkerLoop(composition.queue, executor, {
          workerId: `p1b-${name}-${String(i)}`,
          onError: (e) => errors.push(String(e).slice(0, 160)),
        }).runUntilStopped(stop.signal),
      )
      if (truncate)
        await database.query("DELETE FROM peephole_preview_artifacts")
      const raw0 = rawCounters()
      const t0 = Date.now()
      const jobs = await Promise.all(
        Array.from({ length: spec.requests }, async (_u, index) => {
          const who = requester(seq++)
          const tReq = Date.now()
          const created = await admissionControl(spec, index).create(
            { repository: REPO, contractVersion: "static-v1" },
            `p1b-${runId}-${String(order)}-${String(index)}`,
            who,
          )
          const tCreated = Date.now()
          const seen: Record<string, number> = {}
          let job: PreviewJob = created.job
          const deadline = tCreated + GUARD.maxConditionSeconds * 1000
          while (!TERMINAL.has(job.status) && Date.now() < deadline) {
            seen[job.status] ??= Date.now()
            await sleep(100)
            job = await control.get(created.job.id, who)
          }
          seen[job.status] ??= Date.now()
          const first = [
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
          return {
            jobId: created.job.id,
            status: job.status,
            errorCode: job.errorCode ?? null,
            cacheStatus: created.job.cacheStatus,
            admissionMs: tCreated - tReq,
            queueMs: first === undefined ? null : first - tCreated,
            artifactDigest:
              job.status === "ready"
                ? artifactDigest(
                    path.join(
                      PARENT,
                      "artifacts",
                      /artifacts\/([^/]+)\//.exec(
                        job.artifact?.url ?? "",
                      )?.[1] ?? "-",
                    ),
                  )
                : null,
            e2eMs: Date.now() - tReq,
            phase: Object.fromEntries(
              Object.entries(seen).map(([k, v]) => [k, v - tReq]),
            ),
          }
        }),
      )
      const makespanMs = Date.now() - t0
      stop.abort()
      await Promise.all(loops)
      let after = residueNow()
      for (let i = 0; i < 40 && !clean(after); i++) {
        await sleep(1000)
        after = residueNow()
      }
      const raw1 = rawCounters()
      // Write-back tail: how long the kernel needs to flush what this condition dirtied
      // (a faster copy can merely defer its writes). Bounded to 30 s.
      const dirtyAtEndMb = meminfo("Dirty")
      const writebackAtEndMb = meminfo("Writeback")
      const flushStart = Date.now()
      while (
        Date.now() - flushStart < 30_000 &&
        meminfo("Dirty") + meminfo("Writeback") >= 20
      )
        await sleep(500)
      const flushSeconds = (Date.now() - flushStart) / 1000
      const raw2 = rawCounters()
      // segment statistics
      const byType: Record<string, number[]> = {}
      for (const s of segs) (byType[s.seg] ??= []).push(s.t1 - s.t0)
      const cmdByType: Record<string, number[]> = {}
      for (const c of cmds) (cmdByType[c.cmd] ??= []).push(c.t1 - c.t0)
      const win = samples.slice(fromSample)
      const hostFor = (types: string[]) => {
        const iv = segs.filter((s) => types.includes(s.seg))
        const inside = win.filter((x) =>
          iv.some((s) => x.t >= s.t0 && x.t <= s.t1),
        )
        const avg = (f: (x: HostSample) => number): number =>
          inside.length
            ? inside.reduce((a, x) => a + f(x), 0) / inside.length
            : NaN
        return {
          n: inside.length,
          cpuBusy: avg((x) => x.cpuBusy),
          iowait: avg((x) => x.iowait),
          diskW: avg((x) => x.diskWriteMBs),
          diskUtil: avg((x) => x.diskUtil),
          netRx: avg((x) => x.netRxMBs),
          nodeCores: avg((x) => x.nodeCores),
          nodeMain: avg((x) => x.nodeMainCores),
          nodeBusyThreads: avg((x) => x.nodeBusyThreads),
        }
      }
      const hostBySeg = Object.fromEntries(
        Object.keys(byType).map((t) => [t, hostFor([t])]),
      )
      const hostAll = (f: (x: HostSample) => number): number[] => win.map(f)
      log({
        kind: "condition",
        name,
        mode: spec.mode,
        workers: spec.workers,
        requests: spec.requests,
        order,
        idleLoad,
        net,
        makespanMs,
        deviceWrittenDuringMb:
          ((raw1.sectorsW - raw0.sectorsW) * 512) / 2 ** 20,
        deviceWrittenTotalMb: ((raw2.sectorsW - raw0.sectorsW) * 512) / 2 ** 20,
        dirtyAtEndMb,
        writebackAtEndMb,
        flushSeconds,
        failed: jobs.filter((j) => j.status !== "ready").length,
        // jobs finished without a sandbox of their own (worker-side cache reuse)
        cacheReuse:
          spec.mode === "instr"
            ? jobs.filter((j) => j.status === "ready").length -
              (byType.allocate?.length ?? 0)
            : null,
        jobs,
        segMs: Object.fromEntries(
          Object.entries(byType).map(([k, v]) => [
            k,
            { n: v.length, minMedMax: quantiles(v) },
          ]),
        ),
        cmdMs: Object.fromEntries(
          Object.entries(cmdByType).map(([k, v]) => [
            k,
            { n: v.length, minMedMax: quantiles(v) },
          ]),
        ),
        hostBySeg,
        host: {
          cpuAvg:
            hostAll((x) => x.cpuBusy).reduce((a, b) => a + b, 0) /
            Math.max(1, win.length),
          cpuMax: Math.max(...hostAll((x) => x.cpuBusy)),
          iowaitMax: Math.max(...hostAll((x) => x.iowait)),
          diskWMaxMBs: Math.max(...hostAll((x) => x.diskWriteMBs)),
          diskUtilMax: Math.max(...hostAll((x) => x.diskUtil)),
          netRxMaxMBs: Math.max(...hostAll((x) => x.netRxMBs)),
          memAvailMinMb: Math.min(...hostAll((x) => x.memAvailMb)),
          swapMaxMb: Math.max(...hostAll((x) => x.swapUsedMb)),
          psiCpuMax: Math.max(...hostAll((x) => x.psiCpu)),
          psiMemMax: Math.max(...hostAll((x) => x.psiMem)),
          psiIoMax: Math.max(...hostAll((x) => x.psiIo)),
          load1Max: Math.max(...hostAll((x) => x.load1)),
          runscProcsMax: Math.max(...hostAll((x) => x.runscProcs)),
          sandboxesMax: Math.max(...hostAll((x) => x.sandboxes)),
          sandboxMemMaxMb: Math.max(...hostAll((x) => x.sandboxMemMb)),
          pgMsMax: Math.max(...hostAll((x) => x.pgMs)),
          nodeCoresMax: Math.max(...hostAll((x) => x.nodeCores)),
          nodeMainMax: Math.max(...hostAll((x) => x.nodeMainCores)),
          nodeBusyThreadsMax: Math.max(...hostAll((x) => x.nodeBusyThreads)),
          dirtyMaxMb: Math.max(...hostAll((x) => x.dirtyMb)),
          writebackMaxMb: Math.max(...hostAll((x) => x.writebackMb)),
          allowedCpus: [...new Set(win.map((x) => x.allowed).filter(Boolean))],
        },
        workerErrors: errors.slice(0, 3),
        allocationErrors: allocationErrors.slice(0, 6),
        residue: after,
        residueClean: clean(after),
      })
      appendFileSync(
        path.join(OUT, "segments.jsonl"),
        JSON.stringify({ name, order, segs, cmds }) + "\n",
      )
      await rm(path.join(PARENT, "artifacts"), { recursive: true, force: true })
      mkdirSync(path.join(PARENT, "artifacts"), {
        recursive: true,
        mode: 0o700,
      })
      if (jobs.some((j) => j.status !== "ready"))
        abortReason ??= `${name} had failed jobs`
      if (!clean(after)) abortReason ??= `${name} left residue`
      if (REST_SECONDS > 0) await sleep(REST_SECONDS * 1000)
    }

    for (const spec of PLAN) {
      if (abortReason) break
      await runCondition(spec)
    }

    if (POLICY && !abortReason) {
      // Duplicate-request policy probe (what the product does today; not a load test).
      const worker = buildWorker("stock")
      const stop = new AbortController()
      const loops = Array.from({ length: 3 }, (_u, i) =>
        new PreviewWorkerLoop(composition.queue, worker, {
          workerId: `p1b-policy-${String(i)}`,
          onError: () => undefined,
        }).runUntilStopped(stop.signal),
      )
      await database.query("DELETE FROM peephole_preview_artifacts")
      const a = requester(9100)
      const sameKey = `p1b-${runId}-samekey-0001`
      const first = await control.create(
        { repository: REPO, contractVersion: "static-v1" },
        sameKey,
        a,
      )
      const again = await control.create(
        { repository: REPO, contractVersion: "static-v1" },
        sameKey,
        a,
      )
      const burst = await Promise.all(
        [1, 2].map((i) =>
          control.create(
            { repository: REPO, contractVersion: "static-v1" },
            `p1b-${runId}-burst-${String(i)}-xx`,
            requester(9100 + i),
          ),
        ),
      )
      const all = [first.job, ...burst.map((b) => b.job)]
      const wait = async (
        id: string,
        who: PreviewRequester,
      ): Promise<string> => {
        let j = await control.get(id, who)
        for (let i = 0; i < 1500 && !TERMINAL.has(j.status); i++) {
          await sleep(200)
          j = await control.get(id, who)
        }
        return j.status
      }
      const statuses = await Promise.all([
        wait(first.job.id, a),
        ...burst.map((b, i) => wait(b.job.id, requester(9101 + i))),
      ])
      const hit = await control.create(
        { repository: REPO, contractVersion: "static-v1" },
        `p1b-${runId}-afterready-01`,
        requester(9200),
      )
      stop.abort()
      await Promise.all(loops)
      log({
        kind: "policy",
        sameKeyRepeat: {
          sameJobId: first.job.id === again.job.id,
          secondCreated: again.created,
        },
        inFlightBurst: {
          jobs: all.length,
          distinctJobIds: new Set(all.map((j) => j.id)).size,
          cacheStatuses: all.map((j) => j.cacheStatus),
          finalStatuses: statuses,
        },
        afterReady: {
          cacheStatus: hit.job.cacheStatus,
          status: hit.job.status,
        },
      })
    }
    const final = residueNow()
    log({ kind: "residue-final", ...final, clean: clean(final), abortReason })
  } finally {
    clearInterval(sampler)
    clearInterval(pgTimer)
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
    process.stderr.write(`P1B fatal: ${String(error).slice(0, 400)}\n`)
    process.exit(1)
  },
)
