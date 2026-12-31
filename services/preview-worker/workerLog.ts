import type { PreviewJobErrorCode } from "../../types/preview"

export const WORKER_LOG_SCHEMA = "peephole.worker-log.v1"

export type WorkerLogEventName =
  | "job_started"
  | "cache_recheck"
  | "sandbox_allocated"
  | "phase_finished"
  | "job_completed"
  | "job_failed"
  | "cleanup_finished"
  | "lease_acquired"
  | "lease_renewed"
  | "lease_finished"

export type WorkerLogRenewOutcome = "ok" | "lost" | "error"
export type WorkerLogLeaseOutcome =
  | "acknowledged"
  | "acknowledge_lost"
  | "released"
  | "release_lost"
  | "release_failed"

export type WorkerLogPhase = "fetch" | "install" | "build" | "publish"
export type WorkerLogOutcome = "ok" | "failed"
export type WorkerLogCacheResult = "reused" | "miss"

export interface WorkerLogEvent {
  schema: typeof WORKER_LOG_SCHEMA
  event: WorkerLogEventName
  correlationId: string
  queueWaitMs?: number
  queueWaitKnown?: boolean
  result?: WorkerLogCacheResult
  phase?: WorkerLogPhase
  outcome?: WorkerLogOutcome
  durationMs?: number
  /**
   * Only on job_completed / job_failed: false when the clock misbehaved (a read
   * threw or was not finite, or time went backwards), in which case durationMs is
   * the old clamped value and must not be measured. Additive; durationMs itself
   * is unchanged.
   */
  durationKnown?: boolean
  errorCode?: PreviewJobErrorCode | "UNKNOWN"
  attempt?: number
  recovered?: boolean
  abandon?: boolean
  renewOutcome?: WorkerLogRenewOutcome
  leaseOutcome?: WorkerLogLeaseOutcome
}

export interface WorkerLogOptions {
  sink?: (event: WorkerLogEvent) => void
  /** Monotonic millisecond clock. Defaults to performance.now(). */
  now?: () => number
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/

/**
 * jobId and correlationId are high-cardinality identifiers: they must never
 * become metric labels.
 */
export function correlationIdFor(jobId: string): string {
  return typeof jobId === "string" && SAFE_ID.test(jobId)
    ? jobId
    : "invalid-job-id"
}

const ERROR_CODES: ReadonlyArray<PreviewJobErrorCode> = [
  "FETCH_FAILED",
  "INSTALL_FAILED",
  "BUILD_FAILED",
  "PUBLISH_FAILED",
  "RUNNER_TIMEOUT",
  "RUNNER_DISK_LIMIT",
  "RUNNER_UNAVAILABLE",
  "ARTIFACT_UNAVAILABLE",
]

function safeCode(code: unknown): PreviewJobErrorCode | "UNKNOWN" {
  for (const known of ERROR_CODES) {
    if (code === known) return known
  }
  return "UNKNOWN"
}

export function createWorkerJobLogger(
  jobId: string,
  options: WorkerLogOptions = {},
) {
  const correlationId = correlationIdFor(jobId)
  const sink = options.sink
  const clock = options.now ?? (() => performance.now())

  let lastFinite = 0
  let clockFault = false
  const now = (): number => {
    try {
      const value: unknown = clock()
      if (typeof value === "number" && Number.isFinite(value)) {
        lastFinite = value
      } else {
        clockFault = true
      }
    } catch {
      clockFault = true
      // a failing clock must never affect the caller
    }
    return lastFinite
  }

  /** One clock read: the clamped duration (unchanged contract) and whether it was really measured. */
  const measure = (startedAt: number): { ms: number; known: boolean } => {
    const raw = now() - startedAt
    const value = Math.round(raw)
    return {
      ms: Number.isFinite(value) ? Math.max(0, value) : 0,
      known: !clockFault && Number.isFinite(raw) && raw >= 0,
    }
  }
  const duration = (startedAt: number): number => measure(startedAt).ms

  const setAttempt = (event: WorkerLogEvent, attempt: number): void => {
    if (
      typeof attempt === "number" &&
      Number.isSafeInteger(attempt) &&
      attempt > 0
    ) {
      event.attempt = attempt
    }
  }

  const emit = (event: WorkerLogEvent): WorkerLogEvent => {
    if (sink) {
      try {
        const out: unknown = sink(event)
        if (
          out !== null &&
          typeof out === "object" &&
          typeof (out as { then?: unknown }).then === "function"
        ) {
          Promise.resolve(out).catch(() => undefined)
        }
      } catch {
        // a failing sink must never affect the caller
      }
    }
    return event
  }

  const base = (event: WorkerLogEventName): WorkerLogEvent => ({
    schema: WORKER_LOG_SCHEMA,
    event,
    correlationId,
  })

  return {
    now,
    jobStarted(queueWaitMs?: number): WorkerLogEvent {
      const event = base("job_started")
      if (
        typeof queueWaitMs === "number" &&
        Number.isFinite(queueWaitMs) &&
        queueWaitMs >= 0
      ) {
        event.queueWaitMs = queueWaitMs
        event.queueWaitKnown = true
      } else {
        event.queueWaitKnown = false
      }
      return emit(event)
    },
    cacheRecheck(result: WorkerLogCacheResult): WorkerLogEvent {
      const event = base("cache_recheck")
      event.result = result === "reused" ? "reused" : "miss"
      return emit(event)
    },
    sandboxAllocated(startedAt: number): WorkerLogEvent {
      const event = base("sandbox_allocated")
      event.durationMs = duration(startedAt)
      return emit(event)
    },
    phaseFinished(
      phase: WorkerLogPhase,
      outcome: WorkerLogOutcome,
      startedAt: number,
    ): WorkerLogEvent {
      const event = base("phase_finished")
      event.phase = phase
      event.outcome = outcome
      event.durationMs = duration(startedAt)
      return emit(event)
    },
    jobCompleted(startedAt: number): WorkerLogEvent {
      const event = base("job_completed")
      const measured = measure(startedAt)
      event.durationMs = measured.ms
      event.durationKnown = measured.known
      return emit(event)
    },
    jobFailed(code: PreviewJobErrorCode, startedAt: number): WorkerLogEvent {
      const event = base("job_failed")
      event.errorCode = safeCode(code)
      const measured = measure(startedAt)
      event.durationMs = measured.ms
      event.durationKnown = measured.known
      return emit(event)
    },
    cleanupFinished(
      outcome: WorkerLogOutcome,
      startedAt: number,
    ): WorkerLogEvent {
      const event = base("cleanup_finished")
      event.outcome = outcome
      event.durationMs = duration(startedAt)
      return emit(event)
    },
    leaseAcquired(
      attempt: number,
      recovered: boolean,
      abandon: boolean,
    ): WorkerLogEvent {
      const event = base("lease_acquired")
      setAttempt(event, attempt)
      event.recovered = recovered === true
      event.abandon = abandon === true
      return emit(event)
    },
    leaseRenewed(
      outcome: WorkerLogRenewOutcome,
      attempt: number,
    ): WorkerLogEvent {
      const event = base("lease_renewed")
      event.renewOutcome =
        outcome === "ok" || outcome === "lost" ? outcome : "error"
      setAttempt(event, attempt)
      return emit(event)
    },
    leaseFinished(
      outcome: WorkerLogLeaseOutcome,
      startedAt: number,
      attempt: number,
    ): WorkerLogEvent {
      const event = base("lease_finished")
      event.leaseOutcome = outcome
      setAttempt(event, attempt)
      event.durationMs = duration(startedAt)
      return emit(event)
    },
  }
}
