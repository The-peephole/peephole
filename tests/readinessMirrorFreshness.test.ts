import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  createCollectorRunner,
  eraseCollector,
} from "../services/observability/collector"
import { collectorMetricDefinitions } from "../services/observability/collectorMetrics"
import { createMetricsRegistry } from "../services/observability/metricsRegistry"
import {
  createReadinessMirror,
  readReadinessFacts,
} from "../services/observability/readinessMirror"
import { ReadinessProbe } from "../services/production/readiness"

describe("readiness mirror freshness through the runner (the original result's age decides)", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  function harness() {
    const registry = createMetricsRegistry(collectorMetricDefinitions())
    const probe = new ReadinessProbe({
      checks: [{ name: "database", run: () => true }],
      now: () => Date.now(),
      log: () => undefined,
    })
    const runner = createCollectorRunner({
      registry,
      collectors: [eraseCollector(createReadinessMirror(probe))], // 15 s interval: results are shown for 60 s
      now: () => Date.now(),
      wallNow: () => Date.now(),
    })
    const read = (name: string, labels?: Record<string, string>) => {
      runner.freshen()
      return registry
        .snapshot()
        .families.find((f) => f.name === name)
        ?.samples.find(
          (s) =>
            !labels || Object.values(labels).every((v, i) => s.labels[i] === v),
        )?.value
    }
    return { probe, runner, read }
  }

  it("shows a result up to exactly 60 s old and omits it one millisecond later, while the collector itself stays fresh", async () => {
    const { probe, runner, read } = harness()
    await probe.isReady() // evaluated at T0; nothing evaluates it again
    runner.start()
    await vi.advanceTimersByTimeAsync(1)
    expect(read("peephole_readiness_check_ok", { check: "database" })).toBe(1)
    await vi.advanceTimersByTimeAsync(59_998) // T0 + 59.999 s
    expect(read("peephole_readiness_check_ok", { check: "database" })).toBe(1)
    await vi.advanceTimersByTimeAsync(1) // T0 + 60.000 s: still shown
    expect(read("peephole_readiness_check_ok", { check: "database" })).toBe(1)
    await vi.advanceTimersByTimeAsync(1) // T0 + 60.001 s
    expect(
      read("peephole_readiness_check_ok", { check: "database" }),
    ).toBeUndefined()
    // the collector ran a moment ago and keeps succeeding: its own age is NOT the age of the result
    expect(
      read("peephole_collector_age_seconds", { collector: "readiness" }) ?? 99,
    ).toBeLessThan(15)
    expect(
      read("peephole_collector_last_run_ok", { collector: "readiness" }),
    ).toBe(1)
    // later collections find the result too old and keep it omitted
    await vi.advanceTimersByTimeAsync(30_000)
    expect(
      read("peephole_readiness_check_ok", { check: "database" }),
    ).toBeUndefined()
    await runner.stop()
  })

  it("a /readyz poll renews the result and the mirror shows it again at the next collection", async () => {
    const { probe, runner, read } = harness()
    await probe.isReady()
    runner.start()
    await vi.advanceTimersByTimeAsync(61_000)
    expect(
      read("peephole_readiness_check_ok", { check: "database" }),
    ).toBeUndefined()
    await probe.isReady() // the probe's cache (2 s) has long expired: a real re-evaluation
    await vi.advanceTimersByTimeAsync(15_000)
    expect(read("peephole_readiness_check_ok", { check: "database" })).toBe(1)
    await runner.stop()
  })

  it("is exact at the collection boundary too: a result already older than the limit is not shown at all", () => {
    const stale = {
      snapshot: () => ({
        shuttingDown: false,
        ready: true,
        checks: [
          { name: "database", state: "ok" as const, ageMs: 60_000 },
          { name: "disk", state: "ok" as const, ageMs: 60_001 },
        ],
      }),
    }
    const facts = readReadinessFacts(stale, 60_000)
    expect(facts.checks.map((c) => [c.name, c.remainingMs])).toEqual([
      ["database", 0],
    ])
  })
})
