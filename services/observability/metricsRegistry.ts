/**
 * Fixed-series metrics registry (M1, docs/METRICS_DESIGN.md).
 *
 * Rules, shared with the worker log and the worker aggregator:
 * - The series set is fixed at construction from literal definitions. Nothing
 *   at run time can create a series: a metric name, a label name and every
 *   label value must be one of the closed sets in the definitions, otherwise
 *   the input is rejected (and counted) and no state changes.
 * - Recording never throws and never returns a promise. A rejected input
 *   returns `false` and leaves the registry exactly as it was.
 * - A gauge is *unknown* until it has been set (an unknown gauge is omitted
 *   from a snapshot, it is never reported as 0); counters and histograms
 *   start at a real zero.
 * - `snapshot()` returns fresh, deeply frozen plain data on every call.
 *
 * Pure in-memory code: no I/O, no timers, no globals. Not wired into the
 * product yet (M2).
 */

export const METRICS_SNAPSHOT_SCHEMA = "peephole.metrics-snapshot.v1"

/** Hard cap on the exposed series of a catalogue (docs/METRICS_DESIGN.md, 8.1). */
export const MAX_SERIES = 600
/** Hard cap on one rendered exposition (docs/METRICS_DESIGN.md, 8.2). */
export const MAX_OUTPUT_BYTES = 96 * 1024
export const MAX_LABEL_COMBINATIONS = 128
export const MAX_HISTOGRAM_BOUNDS = 32

export const METRIC_NAME = /^peephole_[a-z][a-z0-9_]{0,79}$/
export const LABEL_NAME = /^[a-z][a-z0-9_]{0,31}$/
/** The only characters a label value can contain; checked again by the formatter. */
export const LABEL_VALUE = /^[A-Za-z0-9_.:+-]{1,40}$/
export const HELP_TEXT = /^[A-Za-z0-9 ,.;:()_/+%=-]{1,160}$/

export type MetricType = "counter" | "gauge" | "histogram"

export interface LabelDefinition {
  readonly name: string
  /** The closed set of values; nothing else can ever be recorded. */
  readonly values: readonly string[]
}

export interface MetricDefinition {
  readonly name: string
  readonly type: MetricType
  /** A fixed literal, never built from input. */
  readonly help: string
  readonly labels?: readonly LabelDefinition[]
  /** Histograms only: finite, positive, strictly increasing upper bounds in the exposition unit (seconds). */
  readonly buckets?: readonly number[]
}

export type LabelValues = Readonly<Record<string, string>>

export type RejectReason =
  "unknown_metric" | "wrong_type" | "labels" | "value" | "internal"

export interface MetricSample {
  /** Label values in the order of the family's `labelNames`. */
  readonly labels: readonly string[]
  /** Counter and gauge. */
  readonly value?: number
  /** Histogram: non-cumulative per-bound counts (length bounds + 1, the last is above every bound). */
  readonly bucketCounts?: readonly number[]
  readonly count?: number
  readonly sum?: number
}

export interface MetricFamilySnapshot {
  readonly name: string
  readonly type: MetricType
  readonly help: string
  readonly labelNames: readonly string[]
  readonly buckets?: readonly number[]
  readonly samples: readonly MetricSample[]
}

export interface MetricsSnapshot {
  readonly schema: typeof METRICS_SNAPSHOT_SCHEMA
  readonly families: readonly MetricFamilySnapshot[]
}

export interface MetricsRegistry {
  /** Adds `by` (finite, >= 0, default 1) to a counter; saturates at Number.MAX_SAFE_INTEGER. */
  inc(name: string, labels?: LabelValues, by?: number): boolean
  /** Sets a gauge to a finite number. */
  set(name: string, labels: LabelValues | undefined, value: number): boolean
  /** Returns a gauge to *unknown* (omitted from snapshots). */
  unset(name: string, labels?: LabelValues): boolean
  /**
   * Sets and unsets gauges as ONE step: every entry is validated first (a known
   * gauge, a defined label combination, a finite value, no series named twice
   * across `sets` and `unsets`); if any entry is invalid nothing changes and
   * it returns false, otherwise everything is applied and it returns true.
   */
  commitGauges(
    sets: ReadonlyArray<{
      readonly name: string
      readonly labels?: LabelValues
      readonly value: number
    }>,
    unsets: ReadonlyArray<{
      readonly name: string
      readonly labels?: LabelValues
    }>,
  ): boolean
  /** Records a finite, non-negative observation (in the exposition unit) into a histogram. */
  observe(name: string, labels: LabelValues | undefined, value: number): boolean
  snapshot(): MetricsSnapshot
  /** Number of inputs rejected so far, by reason. */
  rejected(): Readonly<Record<RejectReason, number>>
  readonly seriesCount: number
  readonly definitions: readonly MetricDefinition[]
}

interface NormalizedLabel {
  readonly name: string
  readonly values: readonly string[]
}

interface NormalizedMetric {
  readonly name: string
  readonly type: MetricType
  readonly help: string
  readonly labels: readonly NormalizedLabel[]
  readonly buckets: readonly number[]
  /** Every label combination, in definition order (first label slowest). */
  readonly combinations: readonly (readonly string[])[]
}

/**
 * The names a family puts on the wire: its own name, or for a histogram its
 * `_bucket`, `_sum` and `_count` series. Two families must never share one.
 */
export function exposedNames(family: {
  readonly name: string
  readonly type: MetricType
}): readonly string[] {
  return family.type === "histogram"
    ? [`${family.name}_bucket`, `${family.name}_sum`, `${family.name}_count`]
    : [family.name]
}

function fail(message: string): never {
  // Setup-time only: definitions are code constants, never request input.
  throw new Error(`METRICS_DEFINITION_${message}`)
}

function combinationsOf(labels: readonly NormalizedLabel[]): string[][] {
  let out: string[][] = [[]]
  for (const label of labels) {
    const next: string[][] = []
    for (const prefix of out) {
      for (const value of label.values) next.push([...prefix, value])
    }
    out = next
  }
  return out
}

function histogramSeries(bounds: number): number {
  // one line per bound, "+Inf", "_sum" and "_count"
  return bounds + 1 + 2
}

/** Validates definitions and returns them normalized. Throws a fixed-code error on any problem. */
function normalize(
  definitions: readonly MetricDefinition[],
  maxSeries: number,
): { metrics: NormalizedMetric[]; seriesCount: number } {
  const metrics: NormalizedMetric[] = []
  const exposed = new Set<string>()
  let seriesCount = 0
  for (const definition of definitions) {
    const { name, type, help } = definition
    if (typeof name !== "string" || !METRIC_NAME.test(name)) fail("NAME")
    if (type !== "counter" && type !== "gauge" && type !== "histogram")
      fail("TYPE")
    if (typeof help !== "string" || !HELP_TEXT.test(help)) fail("HELP")
    if (type === "counter" && !name.endsWith("_total")) fail("COUNTER_SUFFIX")
    if (type === "histogram" && /_(bucket|sum|count|total)$/.test(name))
      fail("HISTOGRAM_SUFFIX")
    for (const exposedName of exposedNames({ name, type })) {
      if (exposed.has(exposedName)) fail("DUPLICATE_NAME")
      exposed.add(exposedName)
    }

    const labels: NormalizedLabel[] = []
    const labelNames = new Set<string>()
    for (const label of definition.labels ?? []) {
      if (typeof label.name !== "string" || !LABEL_NAME.test(label.name))
        fail("LABEL_NAME")
      if (label.name === "le" || labelNames.has(label.name))
        fail("LABEL_NAME_RESERVED_OR_DUPLICATE")
      labelNames.add(label.name)
      if (!Array.isArray(label.values) || label.values.length === 0)
        fail("LABEL_VALUES_EMPTY")
      const seen = new Set<string>()
      for (const value of label.values) {
        if (typeof value !== "string" || !LABEL_VALUE.test(value))
          fail("LABEL_VALUE")
        if (seen.has(value)) fail("LABEL_VALUE_DUPLICATE")
        seen.add(value)
      }
      labels.push({ name: label.name, values: [...label.values] })
    }

    let buckets: number[] = []
    if (type === "histogram") {
      const given = definition.buckets
      if (
        !Array.isArray(given) ||
        given.length === 0 ||
        given.length > MAX_HISTOGRAM_BOUNDS
      )
        fail("BUCKETS")
      buckets = [...given]
      let previous = 0
      for (const bound of buckets) {
        if (
          typeof bound !== "number" ||
          !Number.isFinite(bound) ||
          bound <= previous
        )
          fail("BUCKETS_ORDER")
        previous = bound
      }
    } else if (definition.buckets !== undefined) {
      fail("BUCKETS_NOT_HISTOGRAM")
    }

    const combinations = combinationsOf(labels)
    if (combinations.length > MAX_LABEL_COMBINATIONS) fail("COMBINATIONS")
    seriesCount +=
      combinations.length *
      (type === "histogram" ? histogramSeries(buckets.length) : 1)
    if (seriesCount > maxSeries) fail("SERIES_CAP")
    metrics.push({ name, type, help, labels, buckets, combinations })
  }
  return { metrics, seriesCount }
}

/** The number of exposed series of a catalogue; throws on an invalid definition or above the cap. */
export function computeSeriesCount(
  definitions: readonly MetricDefinition[],
  maxSeries: number = MAX_SERIES,
): number {
  return normalize(definitions, maxSeries).seriesCount
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const item of Object.values(value as Record<string, unknown>))
      deepFreeze(item)
    Object.freeze(value)
  }
  return value
}

interface Cells {
  /** counter and gauge value per combination */
  values: number[]
  /** gauge: has it been set */
  known: boolean[]
  /** histogram */
  bucketCounts: number[][]
  counts: number[]
  sums: number[]
}

export function createMetricsRegistry(
  definitions: readonly MetricDefinition[],
  options: { maxSeries?: number } = {},
): MetricsRegistry {
  const { metrics, seriesCount } = normalize(
    definitions,
    options.maxSeries ?? MAX_SERIES,
  )
  const copies: MetricDefinition[] = definitions.map((definition) =>
    deepFreeze({
      name: definition.name,
      type: definition.type,
      help: definition.help,
      ...(definition.labels
        ? {
            labels: definition.labels.map((label) => ({
              name: label.name,
              values: [...label.values],
            })),
          }
        : {}),
      ...(definition.buckets ? { buckets: [...definition.buckets] } : {}),
    }),
  )

  const rejects: Record<RejectReason, number> = {
    unknown_metric: 0,
    wrong_type: 0,
    labels: 0,
    value: 0,
    internal: 0,
  }

  interface Entry {
    metric: NormalizedMetric
    index: Map<string, number>
    cells: Cells
  }
  const entries = new Map<string, Entry>()
  for (const metric of metrics) {
    const index = new Map<string, number>()
    metric.combinations.forEach((combination, position) => {
      index.set(`${combination.join("\u0000")}\u0000`, position)
    })
    const size = metric.combinations.length
    entries.set(metric.name, {
      metric,
      index,
      cells: {
        values: new Array<number>(size).fill(0),
        known: new Array<boolean>(size).fill(false),
        bucketCounts: Array.from({ length: size }, () =>
          new Array<number>(metric.buckets.length + 1).fill(0),
        ),
        counts: new Array<number>(size).fill(0),
        sums: new Array<number>(size).fill(0),
      },
    })
  }

  const reject = (reason: RejectReason): false => {
    rejects[reason] += 1
    return false
  }

  /** Resolves the entry and the combination slot, or returns the reason it cannot. */
  const resolve = (
    name: unknown,
    type: MetricType,
    labels: unknown,
  ): { entry: Entry; slot: number } | RejectReason => {
    if (typeof name !== "string") return "unknown_metric"
    const entry = entries.get(name)
    if (entry === undefined) return "unknown_metric"
    if (entry.metric.type !== type) return "wrong_type"
    const defined = entry.metric.labels
    if (defined.length === 0) {
      if (labels === undefined) return { entry, slot: 0 }
      if (
        labels !== null &&
        typeof labels === "object" &&
        Object.keys(labels).length === 0
      )
        return { entry, slot: 0 }
      return "labels"
    }
    if (labels === null || typeof labels !== "object") return "labels"
    if (Object.keys(labels).length !== defined.length) return "labels"
    let key = ""
    for (const label of defined) {
      const value: unknown = (labels as Record<string, unknown>)[label.name]
      if (typeof value !== "string" || value.length > 40) return "labels"
      key += `${value}\u0000`
    }
    const slot = entry.index.get(key)
    return slot === undefined ? "labels" : { entry, slot }
  }

  const apply = (
    name: unknown,
    type: MetricType,
    labels: unknown,
    effect: (entry: Entry, slot: number) => boolean,
  ): boolean => {
    try {
      const resolved = resolve(name, type, labels)
      if (typeof resolved === "string") return reject(resolved)
      return effect(resolved.entry, resolved.slot) || reject("value")
    } catch {
      return reject("internal")
    }
  }

  const finite = (value: unknown): value is number =>
    typeof value === "number" && Number.isFinite(value)

  return {
    inc(name, labels, by = 1) {
      return apply(name, "counter", labels, (entry, slot) => {
        if (!finite(by) || by < 0) return false
        const next = (entry.cells.values[slot] ?? 0) + by
        entry.cells.values[slot] = Math.min(next, Number.MAX_SAFE_INTEGER)
        return true
      })
    },
    set(name, labels, value) {
      return apply(name, "gauge", labels, (entry, slot) => {
        if (!finite(value)) return false
        entry.cells.values[slot] = value
        entry.cells.known[slot] = true
        return true
      })
    },
    unset(name, labels) {
      return apply(name, "gauge", labels, (entry, slot) => {
        entry.cells.values[slot] = 0
        entry.cells.known[slot] = false
        return true
      })
    },
    commitGauges(sets, unsets) {
      try {
        const planned: Array<{ entry: Entry; slot: number; value?: number }> =
          []
        const seen = new Set<string>()
        const plan = (
          item: { name: unknown; labels?: unknown },
          value: number | undefined,
        ): boolean => {
          const resolved = resolve(item.name, "gauge", item.labels)
          if (typeof resolved === "string") return reject(resolved)
          if (value !== undefined && !finite(value)) return reject("value")
          const key = `${resolved.entry.metric.name} ${String(resolved.slot)}`
          if (seen.has(key)) return reject("labels") // the same series twice
          seen.add(key)
          planned.push({
            ...resolved,
            ...(value === undefined ? {} : { value }),
          })
          return true
        }
        for (const item of sets) if (!plan(item, item.value)) return false
        for (const item of unsets) if (!plan(item, undefined)) return false
        for (const step of planned) {
          if (step.value === undefined) {
            step.entry.cells.values[step.slot] = 0
            step.entry.cells.known[step.slot] = false
          } else {
            step.entry.cells.values[step.slot] = step.value
            step.entry.cells.known[step.slot] = true
          }
        }
        return true
      } catch {
        return reject("internal")
      }
    },
    observe(name, labels, value) {
      return apply(name, "histogram", labels, (entry, slot) => {
        if (!finite(value) || value < 0) return false
        const bounds = entry.metric.buckets
        let bucket = bounds.length
        for (let i = 0; i < bounds.length; i += 1) {
          if (value <= (bounds[i] as number)) {
            bucket = i
            break
          }
        }
        const counts = entry.cells.bucketCounts[slot] as number[]
        counts[bucket] = (counts[bucket] ?? 0) + 1
        entry.cells.counts[slot] = (entry.cells.counts[slot] ?? 0) + 1
        const sum = (entry.cells.sums[slot] ?? 0) + value
        entry.cells.sums[slot] = Number.isFinite(sum) ? sum : Number.MAX_VALUE
        return true
      })
    },
    snapshot() {
      const families: MetricFamilySnapshot[] = []
      for (const { metric, cells } of entries.values()) {
        const samples: MetricSample[] = []
        metric.combinations.forEach((combination, slot) => {
          if (metric.type === "histogram") {
            samples.push({
              labels: [...combination],
              bucketCounts: [...(cells.bucketCounts[slot] as number[])],
              count: cells.counts[slot] as number,
              sum: cells.sums[slot] as number,
            })
          } else if (metric.type === "counter" || cells.known[slot]) {
            samples.push({
              labels: [...combination],
              value: cells.values[slot] as number,
            })
          }
        })
        families.push({
          name: metric.name,
          type: metric.type,
          help: metric.help,
          labelNames: metric.labels.map((label) => label.name),
          ...(metric.type === "histogram"
            ? { buckets: [...metric.buckets] }
            : {}),
          samples,
        })
      }
      return deepFreeze({ schema: METRICS_SNAPSHOT_SCHEMA, families })
    },
    rejected: () => ({ ...rejects }),
    seriesCount,
    definitions: Object.freeze(copies),
  }
}

/**
 * Joins snapshots of independent sources (for example the registry and an
 * adapter). Family names must be distinct **and** no name that appears in the
 * final exposition may appear twice: a histogram `x` also puts `x_bucket`,
 * `x_sum` and `x_count` on the wire, so a gauge called `x_sum` in another
 * source collides with it. Never throws.
 */
export function combineSnapshots(...parts: readonly MetricsSnapshot[]):
  | { ok: true; snapshot: MetricsSnapshot }
  | {
      ok: false
      reason: "DUPLICATE_FAMILY" | "NAME_COLLISION" | "INVALID_SNAPSHOT"
    } {
  try {
    const families = new Set<string>()
    const exposed = new Set<string>()
    const joined: MetricFamilySnapshot[] = []
    for (const part of parts) {
      for (const family of part.families) {
        if (families.has(family.name))
          return { ok: false, reason: "DUPLICATE_FAMILY" }
        families.add(family.name)
        for (const name of exposedNames(family)) {
          if (exposed.has(name)) return { ok: false, reason: "NAME_COLLISION" }
          exposed.add(name)
        }
        joined.push(family)
      }
    }
    return {
      ok: true,
      snapshot: deepFreeze({
        schema: METRICS_SNAPSHOT_SCHEMA,
        families: joined,
      }),
    }
  } catch {
    return { ok: false, reason: "INVALID_SNAPSHOT" }
  }
}
