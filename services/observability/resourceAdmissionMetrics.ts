import type {
  AdmissionObserver,
  AdmissionOutcome,
} from "../preview-worker/resourceAdmission"
import type { MetricDefinition, MetricsRegistry } from "./metricsRegistry"

export const RESOURCE_OUTCOMES = [
  "granted",
  "timeout",
  "aborted",
  "closed",
  "disk",
  "memory",
  "both",
  "unknown",
] as const satisfies readonly AdmissionOutcome[]
export const RESOURCE_METRICS = {
  waiting: "peephole_resource_admission_waiting",
  outcome: "peephole_resource_admission_outcomes_total",
  wait: "peephole_resource_admission_wait_seconds",
} as const

/** One gauge, eight counters and eleven histogram series = 20. */
export function resourceAdmissionMetricDefinitions(): readonly MetricDefinition[] {
  return [
    {
      name: RESOURCE_METRICS.waiting,
      type: "gauge",
      help: "Static worker tickets waiting for process-local resource admission.",
    },
    {
      name: RESOURCE_METRICS.outcome,
      type: "counter",
      help: "Admission ticket outcomes and sampled probe refusals by fixed outcome.",
      labels: [{ name: "outcome", values: RESOURCE_OUTCOMES }],
    },
    {
      name: RESOURCE_METRICS.wait,
      type: "histogram",
      help: "Time spent waiting for a process-local admission ticket in seconds.",
      buckets: [0.01, 0.05, 0.1, 0.5, 1, 5, 15, 30],
    },
  ]
}
export function createResourceAdmissionObserver(
  registry: MetricsRegistry,
): AdmissionObserver {
  return {
    waiting: (count) => {
      registry.set(RESOURCE_METRICS.waiting, undefined, count)
    },
    outcome: (outcome) => {
      registry.inc(RESOURCE_METRICS.outcome, { outcome })
    },
    waited: (seconds) => {
      registry.observe(RESOURCE_METRICS.wait, undefined, seconds)
    },
  }
}
