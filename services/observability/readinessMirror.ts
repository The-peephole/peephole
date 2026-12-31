import type { ReadinessSnapshot } from "../production/readiness"
import type { CollectorDefinition, GaugeValue } from "./collector"
import { READINESS_CHECK_NAMES, READINESS_CHECK_OK } from "./collectorMetrics"

/**
 * The `readiness` collector (docs/METRICS_DESIGN.md 6.6): a mirror of the last
 * result of each readiness check. It only READS `ReadinessProbe.snapshot()`
 * (S4); it never calls `isReady()`, runs no check and starts no timer inside
 * the probe, so `/readyz`, its cache, its timeouts and its log are untouched.
 *
 * Two different ages exist and must not be confused:
 * - the age of the probe's own result (`snapshot().checks[].ageMs`): how long
 *   ago `/readyz` last evaluated that check. The probe is refreshed only when
 *   `/readyz` is polled, so a result nobody refreshed must not be shown as
 *   current: it is omitted once it is **older than `maxAgeMs`** (a result of
 *   exactly `maxAgeMs` is still shown, one millisecond older is not). This is
 *   enforced at scrape time through each value's remaining life, so the
 *   original result's real age decides, not the moment the collector ran;
 * - the age of the collector's own last success
 *   (`peephole_collector_age_seconds{collector="readiness"}`): how long ago
 *   the snapshot was read. It says nothing about how old the results were.
 */
export interface ReadinessSource {
  snapshot(): ReadinessSnapshot
}

const NAMES = new Set<string>(READINESS_CHECK_NAMES)

export interface ReadinessMirrorFacts {
  readonly checks: ReadonlyArray<{
    readonly name: string
    readonly ok: boolean
    /** Milliseconds the result may still be shown: `maxAgeMs` minus its age when read. */
    readonly remainingMs: number
  }>
}

export function readReadinessFacts(
  source: ReadinessSource,
  maxAgeMs: number,
): ReadinessMirrorFacts {
  const snapshot = source.snapshot()
  const checks: Array<{ name: string; ok: boolean; remainingMs: number }> = []
  for (const check of snapshot.checks) {
    if (!NAMES.has(check.name)) continue
    if (check.state === "unknown" || check.ageMs === undefined) continue
    if (check.ageMs > maxAgeMs) continue
    checks.push({
      name: check.name,
      ok: check.state === "ok",
      remainingMs: maxAgeMs - check.ageMs,
    })
  }
  return { checks }
}

export function readinessGauges(facts: ReadinessMirrorFacts): GaugeValue[] {
  return facts.checks.map((check) => ({
    name: READINESS_CHECK_OK,
    labels: { check: check.name },
    value: check.ok ? 1 : 0,
    expiresInMs: check.remainingMs,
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
