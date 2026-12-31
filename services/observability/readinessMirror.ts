import type { ReadinessSnapshot } from "../production/readiness"
import type { CollectorDefinition, GaugeValue } from "./collector"
import { READINESS_CHECK_NAMES, READINESS_CHECK_OK } from "./collectorMetrics"

/**
 * The `readiness` collector (docs/METRICS_DESIGN.md 6.6): a mirror of the last
 * result of each readiness check. It only READS `ReadinessProbe.snapshot()`
 * (S4); it never calls `isReady()`, runs no check and starts no timer inside
 * the probe, so `/readyz`, its cache, its timeouts and its log are untouched.
 *
 * A check that has not finished an evaluation is unknown (omitted), and so is
 * one whose last result is older than `maxAgeMs`: the probe is refreshed only
 * when `/readyz` is polled, and a result nobody refreshed must not be shown as
 * current.
 */
export interface ReadinessSource {
  snapshot(): ReadinessSnapshot
}

const NAMES = new Set<string>(READINESS_CHECK_NAMES)

export interface ReadinessMirrorFacts {
  readonly checks: ReadonlyArray<{
    readonly name: string
    readonly ok: boolean
  }>
}

export function readReadinessFacts(
  source: ReadinessSource,
  maxAgeMs: number,
): ReadinessMirrorFacts {
  const snapshot = source.snapshot()
  const checks: Array<{ name: string; ok: boolean }> = []
  for (const check of snapshot.checks) {
    if (!NAMES.has(check.name)) continue
    if (check.state === "unknown" || check.ageMs === undefined) continue
    if (check.ageMs > maxAgeMs) continue
    checks.push({ name: check.name, ok: check.state === "ok" })
  }
  return { checks }
}

export function readinessGauges(facts: ReadinessMirrorFacts): GaugeValue[] {
  return facts.checks.map((check) => ({
    name: READINESS_CHECK_OK,
    labels: { check: check.name },
    value: check.ok ? 1 : 0,
  }))
}

export function createReadinessMirror(
  source: ReadinessSource,
  timing: { intervalMs?: number; timeoutMs?: number } = {},
): CollectorDefinition<ReadinessMirrorFacts> {
  const intervalMs = timing.intervalMs ?? 15_000
  return {
    name: "readiness",
    intervalMs,
    timeoutMs: timing.timeoutMs ?? 5_000,
    collect: () => readReadinessFacts(source, 4 * intervalMs),
    toGauges: readinessGauges,
    owned: READINESS_CHECK_NAMES.map((check) => ({
      name: READINESS_CHECK_OK,
      labels: { check },
    })),
  }
}
