import { describe, expect, it } from "vitest"

import {
  HOST,
  MAINTENANCE_REAPED_TASKS,
  createHostObservers,
  hostMetricDefinitions,
} from "../services/observability/hostMetrics"
import {
  MAX_OUTPUT_BYTES,
  computeSeriesCount,
  createMetricsRegistry,
} from "../services/observability/metricsRegistry"
import { createMetricsRenderer } from "../services/observability/metricsRenderer"
import { MAINTENANCE_TASKS } from "../services/shared/maintenanceObserver"
import { parseExposition } from "./support/prometheusTextParser"

const setup = () => {
  const registry = createMetricsRegistry(hostMetricDefinitions())
  return { registry, ...createHostObservers(registry) }
}
const value = (
  registry: ReturnType<typeof createMetricsRegistry>,
  name: string,
  labels: string[],
) =>
  registry
    .snapshot()
    .families.find((f) => f.name === name)
    ?.samples.find((s) => s.labels.join("|") === labels.join("|"))?.value

describe("host and maintenance catalogue", () => {
  it("is 36 series: 6 host gauges, 3 admission results, 18 task runs, 8 removal counts, the tick age", () => {
    expect(computeSeriesCount(hostMetricDefinitions())).toBe(36)
    expect(MAINTENANCE_TASKS).toHaveLength(9)
    expect(MAINTENANCE_REAPED_TASKS).toHaveLength(8)
  })
  it("has no removal series for the network reaper, which reports nothing it removed", () => {
    expect(MAINTENANCE_REAPED_TASKS).not.toContain("network")
    const { registry } = setup()
    const reaped = registry
      .snapshot()
      .families.find((f) => f.name === HOST.maintenanceReaped)
    expect(reaped?.samples.some((s) => s.labels.includes("network"))).toBe(
      false,
    )
    expect(reaped?.samples).toHaveLength(8)
  })
  it("the gauges start unknown (no sample), the counters at a real zero", () => {
    const { registry } = setup()
    const byName = new Map(registry.snapshot().families.map((f) => [f.name, f]))
    for (const gauge of [
      HOST.allocations,
      HOST.reservedOutside,
      HOST.bundlesFree,
      HOST.headroom,
      HOST.networkLeases,
      HOST.networkCapacity,
      HOST.maintenanceTickAge,
    ])
      expect(byName.get(gauge)?.samples).toEqual([])
    for (const counter of [
      HOST.admission,
      HOST.maintenanceRuns,
      HOST.maintenanceReaped,
    ])
      expect(byName.get(counter)?.samples.every((s) => s.value === 0)).toBe(
        true,
      )
  })
  it("renders a strict exposition well below the byte limit", () => {
    const { registry, maintenance, sandbox } = setup()
    for (const task of MAINTENANCE_TASKS) {
      maintenance.ran(task, "ok")
      maintenance.reaped(task, 3)
    }
    sandbox.record("admitted")
    const rendered = createMetricsRenderer(hostMetricDefinitions()).render(
      registry.snapshot(),
    )
    expect(rendered.ok).toBe(true)
    if (rendered.ok) {
      expect(parseExposition(rendered.text).length).toBe(10)
      expect(rendered.bytes).toBeLessThan(MAX_OUTPUT_BYTES / 4)
    }
  })
})

describe("observers", () => {
  it("sandbox admission counts each result once and only the three results", () => {
    const { registry, sandbox } = setup()
    sandbox.record("admitted")
    sandbox.record("admitted")
    sandbox.record("refused_disk")
    sandbox.record("failed")
    expect(value(registry, HOST.admission, ["admitted"])).toBe(2)
    expect(value(registry, HOST.admission, ["refused_disk"])).toBe(1)
    expect(value(registry, HOST.admission, ["failed"])).toBe(1)
    sandbox.record("anything else" as never)
    expect(registry.rejected().labels + registry.rejected().value).toBe(1)
  })
  it("maintenance: a run is counted by task and result, removals are added by count and never for an unmeasured task", () => {
    const { registry, maintenance } = setup()
    maintenance.ran("container", "ok")
    maintenance.reaped("container", 3)
    maintenance.ran("container", "ok")
    maintenance.reaped("container", 2)
    maintenance.ran("container", "error")
    maintenance.ran("network", "ok")
    maintenance.reaped("network", 5) // not a measured task: dropped
    maintenance.reaped("secret", 0) // nothing removed: nothing to add
    expect(value(registry, HOST.maintenanceRuns, ["container", "ok"])).toBe(2)
    expect(value(registry, HOST.maintenanceRuns, ["container", "error"])).toBe(
      1,
    )
    expect(value(registry, HOST.maintenanceRuns, ["network", "ok"])).toBe(1)
    expect(value(registry, HOST.maintenanceReaped, ["container"])).toBe(5)
    expect(value(registry, HOST.maintenanceReaped, ["secret"])).toBe(0)
    expect(value(registry, HOST.maintenanceReaped, ["network"])).toBeUndefined()
    // an attempt is not a removal: runs 2 vs removals 5 are independent numbers
    expect(registry.rejected().labels).toBe(0)
  })
  it("no input text reaches the exposition", () => {
    const { registry, maintenance, sandbox } = setup()
    const secret =
      "/var/lib/peephole/jobs/ghp_0123456789abcdef0123456789abcdef0123"
    maintenance.ran(secret as never, "ok")
    sandbox.record(secret as never)
    const rendered = createMetricsRenderer(hostMetricDefinitions()).render(
      registry.snapshot(),
    )
    expect(rendered.ok && rendered.text.includes(secret)).toBe(false)
  })
})
