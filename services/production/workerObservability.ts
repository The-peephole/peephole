import {
  createWorkerMetrics,
  type WorkerMetrics,
} from "../preview-worker/workerMetrics"
import type { WorkerLogEvent } from "../preview-worker/workerLog"

export interface WorkerObservability {
  metrics: WorkerMetrics
  /** Hand this to `PreviewJobWorker` and `PreviewWorkerLoop` as their `log`. */
  sink: (event: WorkerLogEvent) => void
  /** Writes one line with the current metrics snapshot. Never throws. */
  logSnapshot: () => void
}

export interface WorkerObservabilityOptions {
  /** One complete line per call. Defaults to `console.info`. */
  write?: (line: string) => unknown
}

/**
 * Production composition of the structured worker log (P3A) and the metrics
 * aggregator (P3B-1). Each event is written as one JSON line and fed to the
 * aggregator; the two are independent, and neither a failing writer nor a
 * failing aggregator can throw into, or delay, the job, the lease or the
 * resource cleanup (the log module also guards its own sink call).
 *
 * Only what the log module already allowlists is written: fixed enumerations,
 * numeric durations and the job correlation id. Nothing here adds fields.
 */
export function composeWorkerObservability(
  options: WorkerObservabilityOptions = {},
): WorkerObservability {
  const write = options.write ?? ((line: string) => console.info(line))
  const metrics = createWorkerMetrics()

  const emit = (build: () => string): void => {
    try {
      const out = write(build())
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
      emit(() => JSON.stringify(event))
    },
    logSnapshot: () => {
      emit(() => JSON.stringify(metrics.snapshot()))
    },
  }
}
