import {
  createWorkerMetrics,
  type WorkerMetrics,
} from "../preview-worker/workerMetrics"
import { WORKER_LOG_SCHEMA } from "../preview-worker/workerLog"
import type { WorkerLogEvent } from "../preview-worker/workerLog"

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
  readonly writableNeedDrain?: boolean
}

/**
 * Stdout writer that cannot pile up behind a slow consumer: while the stream
 * reports back-pressure the line is dropped (and counted) instead of being
 * buffered without bound or waited for. Losing a log line is acceptable; a
 * stalled worker loop or unbounded memory is not.
 */
export function createDropOnBackpressureWriter(
  stream: LineStream,
): ((line: string) => void) & { dropped(): number } {
  let dropped = 0
  const write = (line: string): void => {
    if (stream.writableNeedDrain === true) {
      dropped += 1
      return
    }
    stream.write(`${line}\n`)
  }
  return Object.assign(write, { dropped: () => dropped })
}

/**
 * Production composition of the structured worker log (P3A) and the metrics
 * aggregator (P3B-1). Each valid event is written as one JSON line and fed to
 * the aggregator; the two are independent. Neither can throw into the job,
 * the lease or the cleanup, and the default writer never waits for a slow
 * stdout (it drops under back-pressure). An already-blocked synchronous
 * stdout of the operating system is outside what this module can prevent.
 *
 * Only what the log module already allowlists is written: fixed enumerations,
 * numeric durations and the job correlation id. Anything that is not an
 * object with the worker-log schema is ignored (not written, not counted).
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
      emit(() =>
        event !== null &&
        typeof event === "object" &&
        (event as { schema?: unknown }).schema === WORKER_LOG_SCHEMA
          ? JSON.stringify(event)
          : undefined,
      )
    },
    logSnapshot: () => {
      emit(() => JSON.stringify(metrics.snapshot()))
    },
  }
}
