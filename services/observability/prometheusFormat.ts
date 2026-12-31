import {
  HELP_TEXT,
  LABEL_NAME,
  LABEL_VALUE,
  MAX_OUTPUT_BYTES,
  MAX_SERIES,
  METRICS_SNAPSHOT_SCHEMA,
  METRIC_NAME,
  exposedNames,
  type MetricFamilySnapshot,
  type MetricsSnapshot,
} from "./metricsRegistry"

/**
 * Prometheus text exposition (version 0.0.4) of a metrics snapshot (M1).
 *
 * A pure function: no I/O, no clock, no globals, never throws. It does not
 * trust its input: names, label names, label values and help text are checked
 * against the same allowlists as the registry, numbers must be finite, a
 * histogram must be internally consistent. Anything wrong makes the whole
 * render fail with a fixed reason; a partly rendered (for example truncated)
 * body is never returned as a result.
 */

export type RenderFailure =
  | "OUTPUT_TOO_LARGE"
  | "TOO_MANY_SERIES"
  | "INVALID_SNAPSHOT"
  /** Only from the trusted renderer: a family, label or label value that is not in the fixed catalogue. */
  | "UNREGISTERED"
  | "INTERNAL"

export type RenderResult =
  | {
      readonly ok: true
      readonly text: string
      readonly bytes: number
      readonly series: number
    }
  | { readonly ok: false; readonly reason: RenderFailure }

export interface RenderOptions {
  readonly maxBytes?: number
  readonly maxSeries?: number
}

class RenderStop extends Error {
  constructor(readonly reason: RenderFailure) {
    super(reason)
  }
}

const isSafeCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0

function formatNumber(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value))
    throw new RenderStop("INVALID_SNAPSHOT")
  return Object.is(value, -0) ? "0" : String(value)
}

function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")
}

function renderFamilies(
  snapshot: MetricsSnapshot,
  maxBytes: number,
  maxSeries: number,
): { text: string; series: number } {
  const lines: string[] = []
  let bytes = 0
  let series = 0
  const names = new Set<string>()

  const push = (line: string, isSample: boolean): void => {
    // every character that can reach a line was validated as ASCII
    bytes += line.length + 1
    if (bytes > maxBytes) throw new RenderStop("OUTPUT_TOO_LARGE")
    if (isSample) {
      series += 1
      if (series > maxSeries) throw new RenderStop("TOO_MANY_SERIES")
    }
    lines.push(line)
  }

  if (
    snapshot === null ||
    typeof snapshot !== "object" ||
    snapshot.schema !== METRICS_SNAPSHOT_SCHEMA
  )
    throw new RenderStop("INVALID_SNAPSHOT")
  const families: readonly MetricFamilySnapshot[] = snapshot.families
  if (!Array.isArray(families)) throw new RenderStop("INVALID_SNAPSHOT")

  for (const family of families) {
    if (family === null || typeof family !== "object")
      throw new RenderStop("INVALID_SNAPSHOT")
    const { name, type, help } = family
    if (typeof name !== "string" || !METRIC_NAME.test(name))
      throw new RenderStop("INVALID_SNAPSHOT")
    if (typeof help !== "string" || !HELP_TEXT.test(help))
      throw new RenderStop("INVALID_SNAPSHOT")
    if (type !== "counter" && type !== "gauge" && type !== "histogram")
      throw new RenderStop("INVALID_SNAPSHOT")
    // a histogram also owns <name>_bucket/_sum/_count: no name may be on the wire twice
    for (const exposed of exposedNames({ name, type })) {
      if (names.has(exposed)) throw new RenderStop("INVALID_SNAPSHOT")
      names.add(exposed)
    }
    const labelNames = family.labelNames
    if (
      !Array.isArray(labelNames) ||
      labelNames.some(
        (label) =>
          typeof label !== "string" ||
          !LABEL_NAME.test(label) ||
          label === "le",
      ) ||
      new Set(labelNames).size !== labelNames.length
    )
      throw new RenderStop("INVALID_SNAPSHOT")
    const bounds = family.buckets
    if (type === "histogram") {
      if (!Array.isArray(bounds) || bounds.length === 0)
        throw new RenderStop("INVALID_SNAPSHOT")
      let previous = 0
      for (const bound of bounds) {
        if (
          typeof bound !== "number" ||
          !Number.isFinite(bound) ||
          bound <= previous
        )
          throw new RenderStop("INVALID_SNAPSHOT")
        previous = bound
      }
    } else if (bounds !== undefined) {
      throw new RenderStop("INVALID_SNAPSHOT")
    }
    if (!Array.isArray(family.samples)) throw new RenderStop("INVALID_SNAPSHOT")

    push(`# HELP ${name} ${help}`, false)
    push(`# TYPE ${name} ${type}`, false)

    const seenLabelSets = new Set<string>()
    for (const sample of family.samples) {
      if (sample === null || typeof sample !== "object")
        throw new RenderStop("INVALID_SNAPSHOT")
      const values = sample.labels
      if (!Array.isArray(values) || values.length !== labelNames.length)
        throw new RenderStop("INVALID_SNAPSHOT")
      for (const value of values) {
        if (typeof value !== "string" || !LABEL_VALUE.test(value))
          throw new RenderStop("INVALID_SNAPSHOT")
      }
      const identity = values.join("\u0000")
      if (seenLabelSets.has(identity)) throw new RenderStop("INVALID_SNAPSHOT")
      seenLabelSets.add(identity)
      const pairs = labelNames.map(
        (label, position) =>
          `${label}="${escapeLabelValue(values[position] as string)}"`,
      )
      const braces = (extra?: string): string => {
        const all = extra === undefined ? pairs : [...pairs, extra]
        return all.length === 0 ? "" : `{${all.join(",")}}`
      }

      if (type === "histogram") {
        const counts = sample.bucketCounts
        const count = sample.count
        if (
          !Array.isArray(counts) ||
          counts.length !== (bounds as readonly number[]).length + 1 ||
          !counts.every(isSafeCount) ||
          !isSafeCount(count)
        )
          throw new RenderStop("INVALID_SNAPSHOT")
        const total = counts.reduce((a: number, b: number) => a + b, 0)
        if (total !== count || !Number.isSafeInteger(total))
          throw new RenderStop("INVALID_SNAPSHOT")
        const sum = sample.sum
        if (typeof sum !== "number" || !Number.isFinite(sum) || sum < 0)
          throw new RenderStop("INVALID_SNAPSHOT")
        let cumulative = 0
        ;(bounds as readonly number[]).forEach((bound, position) => {
          cumulative += counts[position] as number
          push(
            `${name}_bucket${braces(`le="${formatNumber(bound)}"`)} ${cumulative}`,
            true,
          )
        })
        push(`${name}_bucket${braces('le="+Inf"')} ${count}`, true)
        push(`${name}_sum${braces()} ${formatNumber(sum)}`, true)
        push(`${name}_count${braces()} ${count}`, true)
      } else {
        const value = sample.value
        if (type === "counter" && (typeof value !== "number" || value < 0))
          throw new RenderStop("INVALID_SNAPSHOT")
        push(`${name}${braces()} ${formatNumber(value)}`, true)
      }
    }
  }
  return { text: lines.length === 0 ? "" : `${lines.join("\n")}\n`, series }
}

export function renderPrometheus(
  snapshot: MetricsSnapshot,
  options: RenderOptions = {},
): RenderResult {
  try {
    const maxBytes = options.maxBytes ?? MAX_OUTPUT_BYTES
    const maxSeries = options.maxSeries ?? MAX_SERIES
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0)
      return { ok: false, reason: "INTERNAL" }
    if (!Number.isSafeInteger(maxSeries) || maxSeries < 0)
      return { ok: false, reason: "INTERNAL" }
    const { text, series } = renderFamilies(snapshot, maxBytes, maxSeries)
    return { ok: true, text, bytes: text.length, series }
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof RenderStop ? error.reason : "INTERNAL",
    }
  }
}
