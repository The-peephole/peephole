/**
 * Pure verdict logic and small helpers for the real-host /healthz + /readyz
 * validation (tests/realServerReadiness.test.ts, scenarios R0-R3).
 *
 * Everything here is deterministic and runs in portable CI. It never touches
 * the host, never changes product behaviour and never stores a log line:
 * evidence carries only fixed codes and counters.
 */
import { accessSync, constants } from "node:fs"
import { request as httpRequest } from "node:http"
import path from "node:path"

import { runscListProvesNoContainers } from "./m12CombinedSafety"
import { realServerCrashEnabled } from "./serverCrashHarness"

/** Extra exact-"1" gate: approving the B2 crash run never implies this one. */
export const READINESS_REAL_GATE = "PEEPHOLE_B2_REAL_SERVER_READINESS"

export function realServerReadinessEnabled(
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return (
    realServerCrashEnabled(environment, platform) &&
    environment[READINESS_REAL_GATE] === "1"
  )
}

// ------------------------------------------------------------------ Verdicts

export type Verdict = "PASS" | "FAIL" | "INCONCLUSIVE"

export interface Classified {
  verdict: Verdict
  /** Fixed identifier, `[A-Z0-9_]{1,48}`; never free text. */
  code: string
}

const pass = (code: string): Classified => ({ verdict: "PASS", code })
const fail = (code: string): Classified => ({ verdict: "FAIL", code })
const inconclusive = (code: string): Classified => ({
  verdict: "INCONCLUSIVE",
  code,
})

// -------------------------------------------------------------- Server output

export const SIGTERM_LOG_LINE = "[peephole] received SIGTERM, shutting down..."
const READINESS_PREFIX = "[peephole] readiness: "

/** The fixed check names `services/production/readiness.ts` may log. */
export const READINESS_CHECK_NAMES: readonly string[] = [
  "database",
  "disk",
  "workers.static",
  "workers.backend",
  "workers.fullstack",
  "maintenance",
]

export type ReadinessEvent =
  | { kind: "ready" }
  | { kind: "shutting-down" }
  | { kind: "not-ready"; names: string[] }

export type ParsedReadinessLine =
  ReadinessEvent | "NOT_A_READINESS_LINE" | "MALFORMED"

/** Allowlist parser: a readiness line that is not exactly one of the three
 * documented shapes (with only fixed check names) is MALFORMED, so an
 * unexpected token in the log (a path, a size, an id) fails the run. */
export function parseReadinessLine(line: string): ParsedReadinessLine {
  if (!line.startsWith(READINESS_PREFIX)) return "NOT_A_READINESS_LINE"
  const rest = line.slice(READINESS_PREFIX.length)
  if (rest === "ready") return { kind: "ready" }
  if (rest === "not ready (shutting down)") return { kind: "shutting-down" }
  const match = /^not ready \(([a-z.,]+)\)$/.exec(rest)
  const list = match?.[1]
  if (list === undefined) return "MALFORMED"
  const names = list.split(",")
  if (
    names.length === 0 ||
    names.some((n) => !READINESS_CHECK_NAMES.includes(n))
  )
    return "MALFORMED"
  return { kind: "not-ready", names }
}

export interface ReadinessTimeline {
  events: Array<{ index: number; event: ReadinessEvent }>
  malformed: number
  /** Index of the `received SIGTERM` line, or -1. */
  sigtermIndex: number
}

export function readinessTimeline(lines: readonly string[]): ReadinessTimeline {
  const events: ReadinessTimeline["events"] = []
  let malformed = 0
  let sigtermIndex = -1
  lines.forEach((line, index) => {
    if (line === SIGTERM_LOG_LINE && sigtermIndex === -1) sigtermIndex = index
    const parsed = parseReadinessLine(line)
    if (parsed === "MALFORMED") malformed += 1
    else if (parsed !== "NOT_A_READINESS_LINE")
      events.push({ index, event: parsed })
  })
  return { events, malformed, sigtermIndex }
}

export function hasShutdownReadinessLine(lines: readonly string[]): boolean {
  return lines.some((line) => {
    const parsed = parseReadinessLine(line)
    return typeof parsed === "object" && parsed.kind === "shutting-down"
  })
}

// --------------------------------------------------------------- HTTP probing

export type ProbeOutcome =
  | { kind: "http"; status: number; json: unknown }
  | { kind: "closed"; reason: "refused" | "reset" | "eof" }
  | { kind: "timeout" }

/**
 * One loopback GET with a fresh connection (no keep-alive, so an old pooled
 * socket can never answer for the server). A failure is reported as what it
 * was (refused, reset, early end, timeout); the harness never closes a
 * connection itself to avoid seeing a response.
 */
export function probeEndpoint(
  port: number,
  endpoint: string,
  timeoutMs = 3_000,
): Promise<ProbeOutcome> {
  return new Promise((resolve) => {
    let settled = false
    const settle = (outcome: ProbeOutcome) => {
      if (settled) return
      settled = true
      resolve(outcome)
    }
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: "GET",
        path: endpoint,
        agent: false,
        headers: { connection: "close" },
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on("data", (chunk: Buffer) => chunks.push(chunk))
        response.on("end", () => {
          let json: unknown
          try {
            json = JSON.parse(Buffer.concat(chunks).toString("utf8"))
          } catch {
            json = null
          }
          settle({ kind: "http", status: response.statusCode ?? 0, json })
        })
        response.on("aborted", () => settle({ kind: "closed", reason: "eof" }))
        response.on("error", () => settle({ kind: "closed", reason: "reset" }))
        response.on("close", () => settle({ kind: "closed", reason: "eof" }))
      },
    )
    req.setTimeout(timeoutMs, () => {
      settle({ kind: "timeout" })
      req.destroy()
    })
    req.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNREFUSED")
        settle({ kind: "closed", reason: "refused" })
      else if (error.code === "ECONNRESET" || error.code === "EPIPE")
        settle({ kind: "closed", reason: "reset" })
      else settle({ kind: "closed", reason: "eof" })
    })
    req.end()
  })
}

function exactBody(json: unknown, key: string, value: boolean): boolean {
  if (typeof json !== "object" || json === null || Array.isArray(json))
    return false
  const record = json as Record<string, unknown>
  const keys = Object.keys(record)
  return keys.length === 1 && keys[0] === key && record[key] === value
}

export function isHealthzContract(outcome: ProbeOutcome): boolean {
  return (
    outcome.kind === "http" &&
    outcome.status === 200 &&
    exactBody(outcome.json, "ok", true)
  )
}

/** `/readyz` contract: 200 + exactly {"ready":true}, or 503 + exactly
 * {"ready":false}. Nothing else is a valid answer. */
export function isReadyzContract(
  outcome: ProbeOutcome,
  ready: boolean,
): boolean {
  return (
    outcome.kind === "http" &&
    outcome.status === (ready ? 200 : 503) &&
    exactBody(outcome.json, "ready", ready)
  )
}

// ----------------------------------------------------------------------- R0

export function classifyR0(healthz: ProbeOutcome): Classified {
  return isHealthzContract(healthz) ? pass("R0_HEALTHZ_OK") : fail("R0_HEALTHZ")
}

// ----------------------------------------------------------------------- R1

export interface R1Input {
  healthz: ProbeOutcome
  /** Attempts until the first 200 (a cold first evaluation may legitimately be 503). */
  warmupAttempts: number
  warmupReached: boolean
  /** Samples taken after the first 200, one per second. */
  soak: readonly ProbeOutcome[]
  minSamples: number
  stdoutLines: readonly string[]
}

export function classifyR1(input: R1Input): Classified {
  if (!isHealthzContract(input.healthz)) return fail("R1_HEALTHZ")
  if (!input.warmupReached) return fail("R1_NEVER_READY")
  if (input.soak.length < input.minSamples)
    return inconclusive("R1_TOO_FEW_SAMPLES")
  if (!input.soak.every((sample) => isReadyzContract(sample, true)))
    return fail("R1_NOT_READY_DURING_SOAK")
  const timeline = readinessTimeline(input.stdoutLines)
  if (timeline.malformed > 0) return fail("R1_UNEXPECTED_READINESS_LOG")
  const firstReady = timeline.events.findIndex((e) => e.event.kind === "ready")
  if (firstReady === -1) return fail("R1_NO_READY_LOG")
  // After the first "ready" line any further transition is flapping.
  if (timeline.events.length - 1 > firstReady) return fail("R1_FLAPPING")
  return pass("R1_READY_STABLE")
}

// ----------------------------------------------------------------------- R2

export const MIN_JOB_BYTES = 64 * 1024 * 1024

export type DiskReserve =
  | { ok: true; reserveBytes: number; marginBytes: number }
  | { ok: false; result: Classified }

const nonNegative = (value: number) => Number.isSafeInteger(value) && value >= 0

/**
 * reserve = free - hard - job/2. With it, the production startup probe
 * (free >= hard + reserve, an allocation that expects 0 outside bytes) passes
 * by job/2, while admission of a real job (free >= hard + reserve + job)
 * fails by job/2. Nothing is written to any disk.
 */
export function computeDiskReserve(input: {
  freeBytes: number
  hardBytes: number
  jobBytes: number
}): DiskReserve {
  const { freeBytes, hardBytes, jobBytes } = input
  if (![freeBytes, hardBytes, jobBytes].every(nonNegative))
    return { ok: false, result: inconclusive("DISK_INPUT_INVALID") }
  if (jobBytes < MIN_JOB_BYTES)
    return { ok: false, result: inconclusive("DISK_JOB_TOO_SMALL") }
  const marginBytes = Math.floor(jobBytes / 2)
  const reserveBytes = freeBytes - hardBytes - marginBytes
  if (reserveBytes < 0)
    return { ok: false, result: inconclusive("DISK_RESERVE_NEGATIVE") }
  return { ok: true, reserveBytes, marginBytes }
}

export function diskConditions(input: {
  freeBytes: number
  hardBytes: number
  reserveBytes: number
  jobBytes: number
}): { startupAdmits: boolean; jobRefused: boolean } {
  const base = input.hardBytes + input.reserveBytes
  return {
    startupAdmits: input.freeBytes >= base,
    jobRefused: input.freeBytes < base + input.jobBytes,
  }
}

export interface DiskSnapshot {
  freeBytes: number
  /** Production allocator rule, read-only: would an allocation expecting 0 outside bytes be admitted? */
  admitsZero: boolean
  /** ... and one expecting the real per-job reservation? */
  admitsJob: boolean
}

/** Re-verifies, before and after the phase, both the startup-probe condition
 * and the real-job refusal, by arithmetic and by the production allocator
 * rule. Anything that does not hold is INCONCLUSIVE, never a verdict about
 * readiness. */
export function classifyDiskCondition(input: {
  hardBytes: number
  reserveBytes: number
  jobBytes: number
  before: DiskSnapshot
  after: DiskSnapshot
}): Classified {
  const { hardBytes, reserveBytes, jobBytes } = input
  for (const snapshot of [input.before, input.after]) {
    if (!nonNegative(snapshot.freeBytes))
      return inconclusive("DISK_INPUT_INVALID")
    const conditions = diskConditions({
      freeBytes: snapshot.freeBytes,
      hardBytes,
      reserveBytes,
      jobBytes,
    })
    if (!conditions.startupAdmits)
      return inconclusive("DISK_STARTUP_NOT_ADMITTED")
    if (!conditions.jobRefused) return inconclusive("DISK_JOB_NOT_REFUSED")
    if (!snapshot.admitsZero || snapshot.admitsJob)
      return inconclusive("DISK_ALLOCATOR_DISAGREES")
  }
  if (
    Math.abs(input.after.freeBytes - input.before.freeBytes) >
    Math.floor(jobBytes / 4)
  )
    return inconclusive("DISK_FREE_SPACE_MOVED")
  return pass("DISK_CONDITION_HELD")
}

export interface R2Input {
  condition: Classified
  healthz: ProbeOutcome
  samples: readonly ProbeOutcome[]
  minSamples: number
  stdoutLines: readonly string[]
}

export function classifyR2(input: R2Input): Classified {
  // A computation that does not hold is never evidence about readiness.
  if (input.condition.verdict !== "PASS") return input.condition
  if (!isHealthzContract(input.healthz)) return fail("R2_HEALTHZ")
  if (input.samples.length < input.minSamples)
    return inconclusive("R2_TOO_FEW_SAMPLES")
  if (!input.samples.every((sample) => isReadyzContract(sample, false)))
    return fail("R2_NOT_503")
  const timeline = readinessTimeline(input.stdoutLines)
  if (timeline.malformed > 0) return fail("R2_UNEXPECTED_READINESS_LOG")
  if (timeline.events.length === 0) return fail("R2_NO_READINESS_LOG")
  if (timeline.events.some((e) => e.event.kind === "ready"))
    return fail("R2_WAS_READY")
  const last = timeline.events[timeline.events.length - 1]?.event
  if (
    last?.kind !== "not-ready" ||
    last.names.length !== 1 ||
    last.names[0] !== "disk"
  )
    return fail("R2_NOT_ONLY_DISK")
  return pass("R2_NOT_READY_DISK")
}

// ----------------------------------------------------------------------- R3

export interface R3Request {
  /** True only if the harness had already seen the shutdown log line when it started this request. */
  afterShutdownLog: boolean
  outcome: ProbeOutcome
}

export type ResidueCounts = Record<
  | "bundles"
  | "networkLeases"
  | "generatedSecrets"
  | "databaseCredentials"
  | "userEnvironment"
  | "containers"
  | "newMounts"
  | "namespaces"
  | "links"
  | "firewallRules",
  number | null
>

export type ServerExit = {
  code: number | null
  signal: NodeJS.Signals | null
}

/**
 * Number of containers in a runsc root, or null when that cannot be proven.
 * Zero is accepted only through the combined harness contract
 * (runscListProvesNoContainers): a successful, non-timed-out `runsc list
 * --format=json` whose stdout is a valid JSON `[]` or `null`. Empty output,
 * malformed JSON, any other shape, a failed or timed-out command is unknown
 * (null), never zero.
 */
export function runscContainerCount(result: {
  exitCode: number | null
  timedOut: boolean
  stdout: string
}): number | null {
  if (runscListProvesNoContainers(result)) return 0
  if (result.exitCode !== 0 || result.timedOut) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(result.stdout)
  } catch {
    return null
  }
  return Array.isArray(parsed) ? parsed.length : null
}

export interface CleanupInput {
  /** False: the server's identity could not be re-proven, so nothing was signalled. */
  stopVerified: boolean
  /** null: the server did not exit within the allowed time. */
  exit: ServerExit | null
  residue: ResidueCounts
}

/** Shared by R2 and R3: a server that was not provably stopped, did not exit
 * cleanly, left a resource, or whose resource state is unknown is never PASS. */
export function classifyCleanup(
  prefix: "R2" | "R3",
  input: CleanupInput,
): Classified {
  if (!input.stopVerified) return inconclusive(`${prefix}_STOP_UNVERIFIED`)
  if (input.exit === null) return inconclusive(`${prefix}_EXIT_TIMEOUT`)
  if (input.exit.code !== 0 || input.exit.signal !== null)
    return fail(`${prefix}_EXIT_NOT_CLEAN`)
  const counts = Object.values(input.residue)
  if (counts.some((n) => n === null))
    return inconclusive(`${prefix}_RESIDUE_UNKNOWN`)
  if (counts.some((n) => n !== 0)) return fail(`${prefix}_RESIDUE`)
  return pass(`${prefix}_CLEANUP_CLEAN`)
}

/** R2's final verdict. A readiness observation that is not PASS is returned
 * as it is: later cleanup problems never replace or hide it (they are
 * recorded separately). Only an observed PASS can be downgraded by cleanup. */
export function classifyR2Final(input: {
  observation: Classified
  cleanup: Classified
}): Classified {
  if (input.observation.verdict !== "PASS") return input.observation
  if (input.cleanup.verdict !== "PASS") return input.cleanup
  return input.observation
}

export interface R3Input {
  stdoutLines: readonly string[]
  requests: readonly R3Request[]
  stopVerified: boolean
  /** null: the server did not exit within the allowed time. */
  exit: ServerExit | null
  residue: ResidueCounts
}

export interface R3Result extends Classified {
  /** Recorded only; never required (an idle server closes its listener in milliseconds). */
  httpDuringDrain: "OBSERVED" | "NOT_OBSERVED"
  requestsAfterLog: number
}

export function classifyR3(input: R3Input): R3Result {
  const afterLog = input.requests.filter((r) => r.afterShutdownLog)
  const window: R3Result["httpDuringDrain"] = afterLog.some(
    (r) => r.outcome.kind === "http",
  )
    ? "OBSERVED"
    : "NOT_OBSERVED"
  const done = (result: Classified): R3Result => ({
    ...result,
    httpDuringDrain: window,
    requestsAfterLog: afterLog.length,
  })

  const timeline = readinessTimeline(input.stdoutLines)
  if (timeline.malformed > 0) return done(fail("R3_UNEXPECTED_READINESS_LOG"))
  const shutdown = timeline.events.find((e) => e.event.kind === "shutting-down")
  if (!shutdown) return done(fail("R3_NO_SHUTDOWN_LOG"))
  if (timeline.sigtermIndex === -1) return done(fail("R3_NO_SIGTERM_LOG"))
  if (shutdown.index > timeline.sigtermIndex) return done(fail("R3_LOG_ORDER"))

  // A response that says "ready" after the transition is the defect this run
  // exists to find. Closed connections are acceptable and are never induced.
  for (const request of afterLog) {
    if (request.outcome.kind !== "http") continue
    if (
      request.outcome.status === 200 ||
      exactBody(request.outcome.json, "ready", true)
    )
      return done(fail("R3_READY_AFTER_SHUTDOWN"))
    if (!isReadyzContract(request.outcome, false))
      return done(fail("R3_UNEXPECTED_RESPONSE"))
  }
  if (afterLog.some((r) => r.outcome.kind === "timeout"))
    return done(inconclusive("R3_REQUEST_TIMEOUT"))

  const cleanup = classifyCleanup("R3", input)
  return done(cleanup.verdict === "PASS" ? pass("R3_SHUTDOWN_CLEAN") : cleanup)
}

// ------------------------------------------------------------- Child PATH

const DEFAULT_CHILD_PATH =
  "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

/** First directory of the operator's PATH that holds an executable `runsc`.
 * The child's environment is otherwise allowlisted; runsc is the only extra
 * directory it needs when runsc is not installed system-wide. */
export function findRunscDirectory(
  pathVariable: string | undefined,
  isExecutable: (file: string) => boolean = defaultIsExecutable,
): string | null {
  for (const directory of (pathVariable ?? "").split(":")) {
    if (!path.posix.isAbsolute(directory)) continue
    if (isExecutable(path.posix.join(directory, "runsc"))) return directory
  }
  return null
}

function defaultIsExecutable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function childPathWith(runscDirectory: string | null): string {
  if (runscDirectory === null) return DEFAULT_CHILD_PATH
  if (
    !path.posix.isAbsolute(runscDirectory) ||
    /[:\s]/.test(runscDirectory) ||
    runscDirectory.split("/").includes("..")
  )
    throw new Error("READINESS_RUNSC_DIRECTORY_INVALID")
  return DEFAULT_CHILD_PATH.split(":").includes(runscDirectory)
    ? DEFAULT_CHILD_PATH
    : `${runscDirectory}:${DEFAULT_CHILD_PATH}`
}

// ------------------------------------------------------------------ Evidence

export type ReadinessScenario = "R0" | "R1" | "R2" | "R3"

export interface ReadinessEvidence {
  schema: "peephole-b2-server-readiness/v1"
  scenario: ReadinessScenario
  verdict: Verdict | "NOT_RUN"
  /** R2 reports its observation, its cleanup and the final verdict separately. */
  stage?: "OBSERVATION" | "CLEANUP" | "FINAL"
  code: string
  sourceSha: string
  detail?: Record<string, number | null | "OBSERVED" | "NOT_OBSERVED">
}

/** Serializes evidence after proving it contains none of the run's sensitive
 * values and only fixed identifiers. No log line, path or size is accepted. */
export function formatReadinessEvidence(
  evidence: ReadinessEvidence,
  forbidden: readonly string[],
): string {
  if (!/^[A-Z0-9_]{1,48}$/.test(evidence.code))
    throw new Error("READINESS_EVIDENCE_CODE_INVALID")
  if (!/^[0-9a-f]{40}$/.test(evidence.sourceSha))
    throw new Error("READINESS_EVIDENCE_SOURCE_SHA_INVALID")
  for (const key of Object.keys(evidence.detail ?? {}))
    if (!/^[a-zA-Z][a-zA-Z0-9]{0,31}$/.test(key))
      throw new Error("READINESS_EVIDENCE_DETAIL_KEY_INVALID")
  const serialized = JSON.stringify(evidence)
  for (const value of forbidden)
    if (value && serialized.includes(value))
      throw new Error("READINESS_EVIDENCE_CONTAINS_SENSITIVE_VALUE")
  return `[b2-server-readiness-evidence] ${serialized}`
}
