import {
  MAX_SERIES,
  computeSeriesCount,
  type MetricDefinition,
  type MetricsSnapshot,
} from "./metricsRegistry"
import {
  renderPrometheus,
  type RenderOptions,
  type RenderResult,
} from "./prometheusFormat"

/**
 * The output boundary of the product exposition.
 *
 * `renderPrometheus` is a general, pure formatter: it checks that a snapshot
 * is well formed (valid names, characters, numbers, consistent histograms) but
 * it cannot know which series the product is allowed to expose. This module
 * binds it to a **trusted, fixed catalogue**: a snapshot is rendered only if
 * every family, its type, its help text, its label names, its histogram
 * bounds and every label value are exactly the ones in the catalogue.
 * Well-formed but unregistered content (a new family, a label value that
 * merely looks valid) is refused as a whole with `UNREGISTERED`; nothing of it
 * reaches the text.
 *
 * Never throws; a failed render returns no text.
 */

export interface MetricsRenderer {
  render(snapshot: MetricsSnapshot): RenderResult
  /** Series the catalogue can expose at most. */
  readonly seriesCount: number
}

interface TrustedFamily {
  readonly definition: MetricDefinition
  readonly labelNames: readonly string[]
  readonly allowed: readonly ReadonlySet<string>[]
}

const sameList = (
  a: readonly unknown[] | undefined,
  b: readonly unknown[] | undefined,
): boolean =>
  a !== undefined &&
  b !== undefined &&
  a.length === b.length &&
  a.every((value, position) => value === b[position])

/**
 * Creates the renderer for a catalogue. Throws (at set-up, with a fixed code)
 * if the catalogue itself is invalid or above the series cap, so a bad
 * catalogue cannot start.
 */
export function createMetricsRenderer(
  definitions: readonly MetricDefinition[],
  options: RenderOptions = {},
): MetricsRenderer {
  const seriesCount = computeSeriesCount(
    definitions,
    options.maxSeries ?? MAX_SERIES,
  )
  const trusted = new Map<string, TrustedFamily>()
  for (const definition of definitions) {
    const labels = definition.labels ?? []
    trusted.set(definition.name, {
      definition,
      labelNames: labels.map((label) => label.name),
      allowed: labels.map((label) => new Set(label.values)),
    })
  }

  const conforms = (snapshot: MetricsSnapshot): boolean => {
    for (const family of snapshot.families) {
      const known = trusted.get(family.name)
      if (known === undefined) return false
      const { definition } = known
      if (family.type !== definition.type || family.help !== definition.help)
        return false
      if (!sameList(family.labelNames, known.labelNames)) return false
      if (definition.type === "histogram") {
        if (!sameList(family.buckets, definition.buckets)) return false
      } else if (family.buckets !== undefined) {
        return false
      }
      for (const sample of family.samples) {
        if (sample.labels.length !== known.allowed.length) return false
        for (let position = 0; position < sample.labels.length; position += 1) {
          const value = sample.labels[position]
          if (value === undefined || !known.allowed[position]?.has(value))
            return false
        }
      }
    }
    return true
  }

  return {
    seriesCount,
    render(snapshot) {
      try {
        // Structure, characters, numbers and limits first: a malformed snapshot
        // is reported as such.
        const rendered = renderPrometheus(snapshot, options)
        if (!rendered.ok) return rendered
        return conforms(snapshot)
          ? rendered
          : { ok: false, reason: "UNREGISTERED" }
      } catch {
        return { ok: false, reason: "INTERNAL" }
      }
    },
  }
}
