import {
  createWorkerMetrics,
  type WorkerMetrics,
} from "../preview-worker/workerMetrics"
import {
  WORKER_LOG_SCHEMA,
  correlationIdFor,
} from "../preview-worker/workerLog"
import type { WorkerLogEvent } from "../preview-worker/workerLog"

const EVENTS = new Set<string>([
  "job_started",
  "cache_recheck",
  "sandbox_allocated",
  "phase_finished",
  "job_completed",
  "job_failed",
  "cleanup_finished",
  "lease_acquired",
  "lease_renewed",
  "lease_finished",
])
const ENUMS: Readonly<Record<string, ReadonlySet<string>>> = {
  result: new Set(["reused", "miss"]),
  phase: new Set(["fetch", "install", "build", "publish"]),
  outcome: new Set(["ok", "failed"]),
  renewOutcome: new Set(["ok", "lost", "error"]),
  leaseOutcome: new Set([
    "acknowledged",
    "acknowledge_lost",
    "released",
    "release_lost",
    "release_failed",
  ]),
  errorCode: new Set([
    "FETCH_FAILED",
    "INSTALL_FAILED",
    "BUILD_FAILED",
    "PUBLISH_FAILED",
    "RUNNER_TIMEOUT",
    "RUNNER_DISK_LIMIT",
    "RUNNER_UNAVAILABLE",
    "ARTIFACT_UNAVAILABLE",
    "UNKNOWN",
  ]),
}
const NUMBERS = ["queueWaitMs", "durationMs"] as const
const BOOLEANS = [
  "queueWaitKnown",
  "durationKnown",
  "recovered",
  "abandon",
] as const

/**
 * Defence in depth: the worker logger already builds events from enumerations,
 * so real events pass through unchanged. An event that merely carries the
 * schema name is reduced to the allowlisted fields with valid values; anything
 * else it carries is dropped. Returns undefined when it is not a log event.
 */
export function projectWorkerLogEvent(
  event: unknown,
): Record<string, unknown> | undefined {
  if (event === null || typeof event !== "object") return undefined
  const source = event as Record<string, unknown>
  if (source.schema !== WORKER_LOG_SCHEMA) return undefined
  const name = source.event
  if (typeof name !== "string" || !EVENTS.has(name)) return undefined
  const correlation = source.correlationId
  const out: Record<string, unknown> = {
    schema: WORKER_LOG_SCHEMA,
    event: name,
    correlationId:
      typeof correlation === "string"
        ? correlationIdFor(correlation)
        : "invalid-job-id",
  }
  for (const [key, allowed] of Object.entries(ENUMS)) {
    const value = source[key]
    if (typeof value === "string" && allowed.has(value)) out[key] = value
  }
  for (const key of NUMBERS) {
    const value = source[key]
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      out[key] = value
    }
  }
  for (const key of BOOLEANS) {
    const value = source[key]
    if (typeof value === "boolean") out[key] = value
  }
  const attempt = source.attempt
  if (
    typeof attempt === "number" &&
    Number.isSafeInteger(attempt) &&
    attempt > 0
  ) {
    out.attempt = attempt
  }
  return out
}

export interface WorkerObservability {
  metrics: WorkerMetrics
  /** Hand this to `PreviewJobWorker` and `PreviewWorkerLoop` as their `log`. */
  sink: (event: WorkerLogEvent) => void
  /** Writes one line with the current metrics snapshot. Never throws. */
  logSnapshot: () => void
}

export interface WorkerObservabilityOptions {
  /** One complete line per call. Defaults to a non-blocking stdout writer. */
  write?: (line: string) => unknown
}

/** The part of a writable stream the default writer needs. */
export interface LineStream {
  write(chunk: string): unknown
  on?(event: "error", listener: (error: unknown) => void): unknown
  readonly writableNeedDrain?: boolean
  readonly destroyed?: boolean
}

/**
 * Stdout writer that cannot pile up behind a slow consumer: while the stream
 * reports back-pressure the line is dropped (and counted) instead of being
 * buffered without bound or waited for. Losing a log line is acceptable; a
 * stalled worker loop or unbounded memory is not.
 *
 * A stream reports a failed write (EPIPE, closed pipe) asynchronously with an
 * 'error' event, and an 'error' event nobody listens to is an uncaught
 * exception that would take the worker down (console.* guards against this,
 * a direct write does not). The writer therefore listens, remembers the
 * failure, and stops writing (dropping and counting) from then on.
 */
export function createDropOnBackpressureWriter(
  stream: LineStream,
): ((line: string) => void) & { dropped(): number } {
  let dropped = 0
  let failed = false
  try {
    stream.on?.("error", () => {
      failed = true
    })
  } catch {
    // a stream that cannot take a listener is still written to defensively
  }
  const write = (line: string): void => {
    if (
      failed ||
      stream.destroyed === true ||
      stream.writableNeedDrain === true
    ) {
      dropped += 1
      return
    }
    try {
      stream.write(`${line}\n`)
    } catch {
      failed = true
      dropped += 1
    }
  }
  return Object.assign(write, { dropped: () => dropped })
}

/**
 * Production composition of the structured worker log (P3A) and the metrics
 * aggregator (P3B-1). Each valid event is written as one JSON line and fed to
 * the aggregator; the two are independent. Neither can throw into the job,
 * the lease or the cleanup, and the default writer never waits for a slow
 * stdout (it drops under back-pressure) nor lets a broken stdout crash the
 * process. An already-blocked synchronous stdout of the operating system is
 * outside what this module can prevent.
 *
 * Only allowlisted fields with valid values are written (see
 * `projectWorkerLogEvent`): fixed enumerations, numbers, booleans and the
 * validated job correlation id. Anything that is not a worker-log event is
 * not written.
 */
export function composeWorkerObservability(
  options: WorkerObservabilityOptions = {},
): WorkerObservability {
  const write = options.write ?? createDropOnBackpressureWriter(process.stdout)
  const metrics = createWorkerMetrics()

  const emit = (build: () => string | undefined): void => {
    try {
      const line = build()
      if (line === undefined) return
      const out = write(line)
      if (
        out !== null &&
        typeof out === "object" &&
        typeof (out as { then?: unknown }).then === "function"
      ) {
        Promise.resolve(out).catch(() => undefined)
      }
    } catch {
      // logging must never affect the caller
    }
  }

  return {
    metrics,
    sink: (event) => {
      metrics.record(event)
      emit(() => {
        const projected = projectWorkerLogEvent(event)
        return projected === undefined ? undefined : JSON.stringify(projected)
      })
    },
    logSnapshot: () => {
      emit(() => JSON.stringify(metrics.snapshot()))
    },
  }
}
