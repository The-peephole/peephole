/**
 * Shared pieces of the P5 M5/M6 real-host verification and the Singleflight baseline
 * pilot (tests/realMetricsM5M6Verification.test.ts, tests/realSingleflightBaselinePilot.test.ts).
 *
 * The pure part (exposition reading, evidence lines, verdict bookkeeping) never throws and is
 * covered by portable tests (tests/p5RealHarness.test.ts). The host part runs only inside the
 * gated real tests: it spawns the unmodified production server as a test-owned child
 * (serverCrashHarness), seeds job rows through the product's own PostgreSQL store, and reads
 * ground truth from the file system and the kernel. It never changes the product, never fills a
 * disk and never signals anything it did not start.
 */
import { readdir, readFile } from "node:fs/promises"
import path from "node:path"

import { createBuildCacheKey } from "../../core/preview/buildPlan"
import type { PostgresDatabase } from "../../services/preview-api/postgres/database"
import { PostgresPreviewJobStore } from "../../services/preview-api/postgres/jobStore"
import type { BuildPlan, PreviewRepositoryRef } from "../../types/preview"

export const EVIDENCE_SCHEMA = "peephole-p5-m5m6-evidence/v1"
export type Verdict = "PASS" | "FAIL" | "INCONCLUSIVE" | "NOT_RUN"

export interface EvidenceLine {
  readonly phase: string
  readonly check: string
  readonly verdict: Verdict
  readonly detail?: Readonly<Record<string, string | number | boolean | null>>
}

/** One line of evidence; detail keys are letters and digits only so the line can never break the formatter. */
export function formatEvidence(line: EvidenceLine): string {
  const detail: Record<string, string | number | boolean | null> = {}
  for (const [key, value] of Object.entries(line.detail ?? {})) {
    const safe = key.replace(/[^A-Za-z0-9]/g, "")
    if (safe === "") continue
    detail[safe] =
      typeof value === "number" && !Number.isFinite(value) ? null : value
  }
  return `[p5-m5m6-evidence] ${JSON.stringify({
    schema: EVIDENCE_SCHEMA,
    phase: line.phase,
    check: line.check,
    verdict: line.verdict,
    detail,
  })}`
}

export class EvidenceLog {
  readonly lines: EvidenceLine[] = []
  constructor(private readonly write: (text: string) => unknown) {}
  add(
    phase: string,
    check: string,
    verdict: Verdict,
    detail?: EvidenceLine["detail"],
  ): void {
    const line: EvidenceLine = { phase, check, verdict, detail }
    this.lines.push(line)
    try {
      this.write(`${formatEvidence(line)}\n`)
    } catch {
      // evidence printing never ends a run
    }
  }
  count(verdict: Verdict): number {
    return this.lines.filter((l) => l.verdict === verdict).length
  }
}

/** Value of one series of an exposition, or undefined when it is absent (never 0 for absent). */
export function seriesValue(
  text: string,
  name: string,
  labels: Readonly<Record<string, string>> = {},
): number | undefined {
  const wanted = Object.entries(labels)
  for (const line of text.split("\n")) {
    if (line === "" || line.startsWith("#") || !line.startsWith(name)) continue
    const rest = line.slice(name.length)
    if (rest[0] !== " " && rest[0] !== "{") continue
    const brace = rest[0] === "{" ? rest.indexOf("}") : -1
    const labelText = brace >= 0 ? rest.slice(1, brace) : ""
    const valueText = (brace >= 0 ? rest.slice(brace + 1) : rest).trim()
    const found = new Map<string, string>()
    for (const match of labelText.matchAll(/([a-z_][a-z0-9_]*)="([^"]*)"/g))
      found.set(match[1] as string, match[2] as string)
    if (wanted.some(([k, v]) => found.get(k) !== v)) continue
    if (wanted.length === 0 && found.size > 0) continue
    const value = Number(valueText)
    return Number.isFinite(value) ? value : undefined
  }
  return undefined
}

/** Histogram count/sum of one label set (`name_count`, `name_sum`). */
export function histogramOf(
  text: string,
  name: string,
  labels: Readonly<Record<string, string>> = {},
): { count: number; sumSeconds: number } | undefined {
  const count = seriesValue(text, `${name}_count`, labels)
  const sum = seriesValue(text, `${name}_sum`, labels)
  return count === undefined || sum === undefined
    ? undefined
    : { count, sumSeconds: sum }
}

/** Nearest-rank estimate of a quantile from cumulative `le` buckets (an ESTIMATE: the upper edge of the bucket). */
export function bucketQuantileUpperEdge(
  text: string,
  name: string,
  labels: Readonly<Record<string, string>>,
  quantile: number,
): number | undefined {
  const edges: Array<[number, number]> = []
  for (const line of text.split("\n")) {
    if (!line.startsWith(`${name}_bucket{`)) continue
    const brace = line.indexOf("}")
    const labelText = line.slice(name.length + 8, brace)
    const found = new Map<string, string>()
    for (const match of labelText.matchAll(/([a-z_][a-z0-9_]*)="([^"]*)"/g))
      found.set(match[1] as string, match[2] as string)
    if (Object.entries(labels).some(([k, v]) => found.get(k) !== v)) continue
    const le = found.get("le")
    if (le === undefined) continue
    edges.push([
      le === "+Inf" ? Infinity : Number(le),
      Number(line.slice(brace + 1)),
    ])
  }
  edges.sort((a, b) => a[0] - b[0])
  const total = edges.at(-1)?.[1]
  if (total === undefined || total <= 0) return undefined
  const rank = Math.ceil(quantile * total)
  return edges.find(([, cumulative]) => cumulative >= rank)?.[0]
}

/** Exact nearest-rank quantile of a list of measured values. */
export function exactQuantile(
  values: readonly number[],
  quantile: number,
): number | undefined {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b)
  if (sorted.length === 0) return undefined
  return sorted[
    Math.min(sorted.length - 1, Math.ceil(quantile * sorted.length) - 1)
  ]
}

/** Worker log lines (the production sink writes one JSON object per line). */
export interface WorkerLogLine {
  readonly event: string
  readonly correlationId?: string
  readonly phase?: string
  readonly outcome?: string
  readonly result?: string
  readonly errorCode?: string
  readonly durationMs?: number
  readonly durationKnown?: boolean
  readonly recovered?: boolean
  readonly attempt?: number
}
export function parseWorkerLog(lines: readonly string[]): WorkerLogLine[] {
  const out: WorkerLogLine[] = []
  for (const line of lines) {
    if (!line.startsWith("{")) continue
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>
      if (parsed.schema === "peephole.worker-log.v1")
        out.push(parsed as unknown as WorkerLogLine)
    } catch {
      // not a log line
    }
  }
  return out
}
export function countLog(
  log: readonly WorkerLogLine[],
  predicate: (line: WorkerLogLine) => boolean,
): number {
  return log.filter(predicate).length
}

// ---------------------------------------------------------------- host side

export interface JobSeed {
  readonly requesterId: string
  readonly idempotencyKey: string
  readonly repository: PreviewRepositoryRef
  readonly plan: BuildPlan
  readonly runnerVersion: string
  /** Wall-clock budget written into the job's own deadline (the product's default is 15 minutes). */
  readonly deadlineMs: number
}

/**
 * Inserts one queued job exactly as the API's admission does (the product's own
 * PostgresPreviewJobStore.createOrGet inserts the job row and its queue row in one
 * transaction), without the HTTP layer and without the GitHub API. Returns the job id
 * and the database clock at the moment after the insert.
 */
export async function seedQueuedJob(
  database: PostgresDatabase,
  seed: JobSeed,
  newId: () => string,
): Promise<{ jobId: string; created: boolean }> {
  const store = new PostgresPreviewJobStore(database)
  const now = new Date()
  const cacheKey = await createBuildCacheKey(seed.plan, seed.runnerVersion)
  const id = newId()
  const result = await store.createOrGet({
    requesterId: seed.requesterId,
    idempotencyKey: seed.idempotencyKey,
    requestFingerprint: `p5-${id}`,
    job: {
      id,
      requesterId: seed.requesterId,
      repository: structuredClone(seed.repository),
      plan: structuredClone(seed.plan),
      cacheKey,
      cacheStatus: "miss",
      status: "queued",
      artifact: null,
      errorCode: null,
      errorMessage: null,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + seed.deadlineMs).toISOString(),
    },
  })
  return { jobId: result.job.id, created: result.created }
}

export interface JobRow {
  readonly status: string
  readonly errorCode: string | null
  readonly cacheStatus: string
  readonly createdAtMs: number
  readonly updatedAtMs: number
}
export async function readJob(
  database: PostgresDatabase,
  jobId: string,
): Promise<JobRow | null> {
  const result = await database.query<{
    status: string
    error_code: string | null
    cache_status: string
    created_at: Date | string
    updated_at: Date | string
  }>(
    "SELECT status, error_code, cache_status, created_at, updated_at FROM peephole_preview_jobs WHERE id = $1",
    [jobId],
  )
  const row = result.rows[0]
  if (!row) return null
  return {
    status: row.status,
    errorCode: row.error_code,
    cacheStatus: row.cache_status,
    createdAtMs: new Date(row.created_at).getTime(),
    updatedAtMs: new Date(row.updated_at).getTime(),
  }
}

export const TERMINAL = new Set(["ready", "failed", "cancelled", "expired"])

/** Polls the job row until it is terminal; the interval is the measurement error of the latency. */
export async function waitTerminal(
  database: PostgresDatabase,
  jobId: string,
  options: { timeoutMs: number; pollMs: number },
): Promise<{ row: JobRow | null; observedAtMs: number; timedOut: boolean }> {
  const deadline = Date.now() + options.timeoutMs
  for (;;) {
    const row = await readJob(database, jobId)
    if (row && TERMINAL.has(row.status))
      return { row, observedAtMs: performance.now(), timedOut: false }
    if (Date.now() > deadline)
      return { row, observedAtMs: performance.now(), timedOut: true }
    await new Promise((resolve) => setTimeout(resolve, options.pollMs))
  }
}

export interface HostTruth {
  readonly bundles: number
  readonly retired: number
  readonly allocating: number
  /** Sum of the markers' reservations, or null when ANY bundle's marker could not be read (unknown, never 0). */
  readonly reservedBytes: number | null
  /** Bundles whose marker was missing, unreadable or malformed. */
  readonly unreadableMarkers: number
  readonly leases: number
}

const BUNDLE = /^peephole-[0-9a-f]{32}$/
const MARKER = ".peephole-sandbox.json"

/** Ground truth read straight from the directories (no product code): bundle, retired and temporary directories, the sum of the markers' reservations, lease files. */
export async function readHostTruth(
  bundlesDir: string,
  leaseDir: string,
): Promise<HostTruth | null> {
  try {
    const names = await readdir(bundlesDir)
    let reserved = 0
    let unreadable = 0
    let bundles = 0
    for (const name of names) {
      if (!BUNDLE.test(name)) continue
      bundles += 1
      try {
        const marker = JSON.parse(
          await readFile(path.join(bundlesDir, name, MARKER), "utf8"),
        ) as { reservedOutsideBytes?: unknown }
        if (
          typeof marker.reservedOutsideBytes === "number" &&
          Number.isFinite(marker.reservedOutsideBytes)
        )
          reserved += marker.reservedOutsideBytes
        else unreadable += 1
      } catch {
        // missing or unreadable marker: the reservation of this bundle is UNKNOWN, not 0
        unreadable += 1
      }
    }
    const leases = (await readdir(leaseDir, { withFileTypes: true })).filter(
      (entry) => entry.isDirectory() && /^[0-9]+$/.test(entry.name),
    ).length
    return {
      bundles,
      retired: names.filter((n) => n.startsWith(".peephole-destroying-"))
        .length,
      allocating: names.filter((n) => n.startsWith(".peephole-allocating-"))
        .length,
      reservedBytes: unreadable > 0 ? null : reserved,
      unreadableMarkers: unreadable,
      leases,
    }
  } catch {
    return null
  }
}

/** utime + stime of a process in clock ticks (1/100 s on Linux), or null when it cannot be read. */
export async function cpuTicks(pid: number): Promise<number | null> {
  try {
    const stat = await readFile(`/proc/${String(pid)}/stat`, "utf8")
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
    const total = Number(fields[11]) + Number(fields[12])
    return Number.isFinite(total) ? total : null
  } catch {
    return null
  }
}

export async function rssBytes(pid: number): Promise<number | null> {
  try {
    const status = await readFile(`/proc/${String(pid)}/status`, "utf8")
    const match = /^VmRSS:\s+(\d+) kB/m.exec(status)
    return match ? Number(match[1]) * 1024 : null
  } catch {
    return null
  }
}

/** System-wide busy CPU seconds (all cores) since boot, from /proc/stat, or null. */
export async function systemCpuBusySeconds(): Promise<number | null> {
  try {
    const first = (await readFile("/proc/stat", "utf8")).split("\n")[0] ?? ""
    const fields = first.split(/\s+/).slice(1).map(Number)
    if (fields.length < 8 || fields.some((n) => !Number.isFinite(n)))
      return null
    const [
      user = 0,
      nice = 0,
      system = 0,
      ,
      ,
      irq = 0,
      softirq = 0,
      steal = 0,
    ] = fields
    return (user + nice + system + irq + softirq + steal) / 100
  } catch {
    return null
  }
}

export async function memAvailableMb(): Promise<number | null> {
  try {
    const match = /^MemAvailable:\s+(\d+) kB/m.exec(
      await readFile("/proc/meminfo", "utf8"),
    )
    return match ? Math.round(Number(match[1]) / 1024) : null
  } catch {
    return null
  }
}

export async function load1(): Promise<number | null> {
  try {
    const value = Number(
      (await readFile("/proc/loadavg", "utf8")).split(" ")[0],
    )
    return Number.isFinite(value) ? value : null
  } catch {
    return null
  }
}

/** What a reclamation check concludes from the host's directories: clean, or the exact reasons it is not. */
export function classifyReclaim(truth: HostTruth | null): {
  readonly clean: boolean
  readonly unknown: boolean
  readonly reasons: readonly string[]
} {
  if (truth === null)
    return { clean: false, unknown: true, reasons: ["TRUTH_UNREADABLE"] }
  const reasons: string[] = []
  if (truth.bundles !== 0) reasons.push("BUNDLES_LEFT")
  if (truth.retired !== 0) reasons.push("RETIRED_LEFT")
  if (truth.allocating !== 0) reasons.push("ALLOCATING_LEFT")
  if (truth.leases !== 0) reasons.push("LEASES_LEFT")
  if (truth.reservedBytes === null) reasons.push("RESERVATION_UNKNOWN")
  else if (truth.reservedBytes !== 0) reasons.push("RESERVED_BYTES_LEFT")
  return {
    clean: reasons.length === 0,
    unknown: truth.reservedBytes === null && reasons.length === 1,
    reasons,
  }
}

/** after - before of one series; undefined when either exposition is missing or lacks the series (unknown, never 0). */
export function seriesDelta(
  before: string | null,
  after: string | null,
  name: string,
  labels: Readonly<Record<string, string>> = {},
): number | undefined {
  if (before === null || after === null) return undefined
  const a = seriesValue(before, name, labels)
  const b = seriesValue(after, name, labels)
  return a === undefined || b === undefined ? undefined : b - a
}

/** Histogram observation count delta, with the same unknown rule. */
export function histogramCountDelta(
  before: string | null,
  after: string | null,
  name: string,
  labels: Readonly<Record<string, string>> = {},
): number | undefined {
  if (before === null || after === null) return undefined
  const a = histogramOf(before, name, labels)
  const b = histogramOf(after, name, labels)
  return a === undefined || b === undefined ? undefined : b.count - a.count
}

/** True/false when the collector's own series say it is fresh or not; undefined when they are absent. */
export function collectorFresh(
  text: string | null,
  collector: string,
  maxAgeSeconds: number,
): boolean | undefined {
  if (text === null) return undefined
  const ok = seriesValue(text, "peephole_collector_last_run_ok", { collector })
  const age = seriesValue(text, "peephole_collector_age_seconds", { collector })
  if (ok === undefined || age === undefined) return undefined
  return ok === 1 && age <= maxAgeSeconds
}

/** Lines of an exposition worth keeping as diagnostic evidence (host, cleanup, maintenance, collector, loops). */
export function diagnosticMetricLines(text: string | null): string[] {
  if (text === null) return []
  const keep = [
    "peephole_host_",
    "peephole_worker_cleanup_total",
    "peephole_worker_jobs_total",
    "peephole_worker_loops",
    "peephole_maintenance_",
    "peephole_collector_",
    "peephole_readiness_",
  ]
  return text
    .split(String.fromCharCode(10))
    .filter((l) => !l.startsWith("#") && keep.some((k) => l.startsWith(k)))
}
