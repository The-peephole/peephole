import { WORKER_DURATION_BUCKETS_SECONDS } from "./metricsCatalogue"
import type { MetricDefinition, MetricsRegistry } from "./metricsRegistry"
import type {
  PreviewLatencyObserver,
  PreviewLatencyResult,
} from "../preview-api/ports"

/**
 * M6 end-to-end latency (docs/METRICS_DESIGN.md 6.2): one histogram, three
 * fixed results, the worker aggregator's 15 bounds. Labels are literals; nothing
 * from a job (id, repository, cache key, error code) can reach the registry.
 */
export const PREVIEW_END_TO_END = "peephole_preview_end_to_end_seconds"

export const PREVIEW_LATENCY_RESULTS = [
  "ready_hit",
  "ready_miss",
  "failed",
] as const satisfies readonly PreviewLatencyResult[]

/** 3 x 18 = 54 series. */
export function previewLatencyMetricDefinitions(): readonly MetricDefinition[] {
  return Object.freeze([
    {
      name: PREVIEW_END_TO_END,
      type: "histogram",
      help: "Seconds from admission to the terminal state of a preview job, by result; database clock for queued jobs.",
      labels: [{ name: "result", values: PREVIEW_LATENCY_RESULTS }],
      buckets: WORKER_DURATION_BUCKETS_SECONDS,
    },
  ])
}

const KNOWN = new Set<string>(PREVIEW_LATENCY_RESULTS)

/** Never throws and does no I/O. An unknown duration (absent, negative, not finite) is not observed: never a made-up 0. */
export function createPreviewLatencyObserver(
  registry: MetricsRegistry,
): PreviewLatencyObserver {
  return {
    record(result, elapsedMs) {
      try {
        if (!KNOWN.has(result)) return
        if (
          typeof elapsedMs !== "number" ||
          !Number.isFinite(elapsedMs) ||
          elapsedMs < 0
        )
          return
        registry.observe(PREVIEW_END_TO_END, { result }, elapsedMs / 1000)
      } catch {
        // metrics never change a job's outcome
      }
    },
  }
}
