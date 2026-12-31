import { describe, expect, it } from "vitest"

import {
  PREVIEW_END_TO_END,
  PREVIEW_LATENCY_RESULTS,
  createPreviewLatencyObserver,
  previewLatencyMetricDefinitions,
} from "../services/observability/previewLatencyMetrics"
import {
  computeSeriesCount,
  createMetricsRegistry,
} from "../services/observability/metricsRegistry"

function setup() {
  const registry = createMetricsRegistry(previewLatencyMetricDefinitions())
  return { registry, observer: createPreviewLatencyObserver(registry) }
}
const counts = (registry: ReturnType<typeof createMetricsRegistry>) => {
  const family = registry
    .snapshot()
    .families.find((f) => f.name === PREVIEW_END_TO_END)
  return Object.fromEntries(
    (family?.samples ?? []).map((s) => [s.labels.join(","), s.count ?? 0]),
  )
}

describe("peephole_preview_end_to_end_seconds", () => {
  it("is one histogram, three fixed results, 54 series", () => {
    expect(PREVIEW_LATENCY_RESULTS).toEqual([
      "ready_hit",
      "ready_miss",
      "failed",
    ])
    expect(computeSeriesCount(previewLatencyMetricDefinitions())).toBe(54)
    const [definition] = previewLatencyMetricDefinitions()
    expect(definition?.buckets).toHaveLength(15)
    expect(definition?.labels?.map((l) => l.name)).toEqual(["result"])
  })

  it("observes a known result with a known duration, in seconds", () => {
    const { registry, observer } = setup()
    observer.record("ready_miss", 2500)
    observer.record("ready_hit", 40)
    observer.record("failed", 61_000)
    expect(counts(registry)).toEqual({ ready_hit: 1, ready_miss: 1, failed: 1 })
    const miss = registry
      .snapshot()
      .families[0]?.samples.find((s) => s.labels[0] === "ready_miss")
    expect(miss?.sum).toBeCloseTo(2.5)
  })

  it("never observes an unknown or invalid duration, and never invents a 0", () => {
    const { registry, observer } = setup()
    for (const bad of [
      undefined,
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "5" as unknown as number,
    ])
      observer.record("ready_miss", bad)
    expect(counts(registry)).toEqual({ ready_hit: 0, ready_miss: 0, failed: 0 })
    observer.record("ready_miss", 0) // a real zero is a real observation
    expect(counts(registry).ready_miss).toBe(1)
  })

  it("the observer itself refuses an unknown duration (the registry is not what protects it)", () => {
    const calls: unknown[][] = []
    const observer = createPreviewLatencyObserver({
      observe: (...args: unknown[]) => void calls.push(args),
    } as never)
    for (const bad of [
      undefined,
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "5" as unknown as number,
    ])
      observer.record("failed", bad)
    expect(calls).toEqual([])
    observer.record("failed", 1500)
    expect(calls).toEqual([[PREVIEW_END_TO_END, { result: "failed" }, 1.5]])
  })

  it("an unknown result creates no series and does not throw", () => {
    const { registry, observer } = setup()
    expect(() =>
      observer.record("job-123" as unknown as "failed", 10),
    ).not.toThrow()
    expect(registry.seriesCount).toBe(54)
    expect(counts(registry)).toEqual({ ready_hit: 0, ready_miss: 0, failed: 0 })
  })
})
