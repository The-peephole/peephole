import { describe, expect, it, vi } from "vitest"
import { ResourceAdmissionGate } from "../services/preview-worker/resourceAdmission"
import {
  createResourceAdmissionObserver,
  resourceAdmissionMetricDefinitions,
  RESOURCE_METRICS,
} from "../services/observability/resourceAdmissionMetrics"
import {
  MAX_SERIES,
  computeSeriesCount,
  createMetricsRegistry,
} from "../services/observability/metricsRegistry"
import {
  selfMetricDefinitions,
  httpMetricDefinitions,
  WORKER_METRIC_DEFINITIONS,
} from "../services/observability/metricsCatalogue"
import { collectorMetricDefinitions } from "../services/observability/collectorMetrics"
import { hostMetricDefinitions } from "../services/observability/hostMetrics"
import { previewLatencyMetricDefinitions } from "../services/observability/previewLatencyMetrics"

describe("resource admission telemetry", () => {
  it("adds exactly 20 bounded series to 565, below the 600 cap", () => {
    const additions = resourceAdmissionMetricDefinitions()
    expect(computeSeriesCount(additions)).toBe(20)
    const full = [
      ...selfMetricDefinitions("0.3.1"),
      ...httpMetricDefinitions(),
      ...collectorMetricDefinitions(),
      ...hostMetricDefinitions(),
      ...previewLatencyMetricDefinitions(),
      ...WORKER_METRIC_DEFINITIONS,
      ...additions,
    ]
    expect(computeSeriesCount(full)).toBe(585)
    expect(computeSeriesCount(full)).toBeLessThanOrEqual(MAX_SERIES)
  })
  it("records a bounded refusal, wait, and grant without identifiers", async () => {
    vi.useFakeTimers()
    try {
      const registry = createMetricsRegistry(
        resourceAdmissionMetricDefinitions(),
      )
      let free = false
      const gate = new ResourceAdmissionGate(
        { disk: async () => free, memory: async () => true },
        {
          now: () => Date.now(),
          setTimeout: (f, ms) => setTimeout(f, ms),
          clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
        },
        { pollMs: 10, probeTimeoutMs: 100 },
      )
      gate.setObserver(createResourceAdmissionObserver(registry))
      const result = gate.acquire({
        diskBytes: 1,
        memoryBytes: 1,
        deadline: Date.now() + 1000,
        minimumExecutionMs: 0,
        signal: new AbortController().signal,
      })
      await vi.advanceTimersByTimeAsync(1)
      let families = registry.snapshot().families
      expect(
        families.find((x) => x.name === RESOURCE_METRICS.waiting)?.samples[0]
          ?.value,
      ).toBe(1)
      expect(
        families
          .find((x) => x.name === RESOURCE_METRICS.outcome)
          ?.samples.find((x) => x.labels[0] === "disk")?.value,
      ).toBe(1)
      free = true
      await vi.advanceTimersByTimeAsync(10)
      const token = await result
      token.release(true)
      families = registry.snapshot().families
      expect(
        families.find((x) => x.name === RESOURCE_METRICS.waiting)?.samples[0]
          ?.value,
      ).toBe(0)
      expect(
        families
          .find((x) => x.name === RESOURCE_METRICS.outcome)
          ?.samples.find((x) => x.labels[0] === "granted")?.value,
      ).toBe(1)
      expect(
        families.find((x) => x.name === RESOURCE_METRICS.wait)?.samples[0]
          ?.count,
      ).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })
  it("ignores throwing observers without changing grants or cleanup", async () => {
    const gate = new ResourceAdmissionGate(
      { disk: async () => true, memory: async () => true },
      {
        now: () => Date.now(),
        setTimeout: (f, ms) => setTimeout(f, ms),
        clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
      },
      { pollMs: 10, probeTimeoutMs: 100 },
    )
    const fail = () => {
      throw new Error("sink failure")
    }
    gate.setObserver({ waiting: fail, outcome: fail, waited: fail })
    const token = await gate.acquire({
      diskBytes: 1,
      memoryBytes: 1,
      deadline: Date.now() + 1000,
      minimumExecutionMs: 0,
      signal: new AbortController().signal,
    })
    token.assertCanAllocate()
    token.markDiskDurable()
    token.release(true)
  })
})
