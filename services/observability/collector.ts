import type { LabelValues, MetricsRegistry } from "./metricsRegistry"

/**
 * Background collectors (M4, docs/METRICS_DESIGN.md 8.4).
 *
 * A collector reads some facts on a timer and commits them to the registry.
 * Nothing here runs on a request path or a scrape path: the scrape only reads
 * what the registry already holds (and `freshen()`, which is memory-only).
 *
 * Contract, each point tested:
 * - one run per collector at a time: a tick that finds an earlier run still
 *   unfinished starts nothing, however long that run takes. A timeout marks the
 *   run as timed out and aborts its signal (so abortable work such as a
 *   database connection really ends); the slot is freed only when the work has
 *   actually settled;
 * - a late result of a timed-out run is discarded, never committed;
 * - a failed or timed-out run keeps the previous values and never writes a
 *   zero or a partial result. A result is committed atomically: every value
 *   must name a series the collector owns (a gauge, no duplicates, finite and
 *   non-negative) or nothing changes, and a rejected result is an `error`, not
 *   a success and not a freshness update;
 * - values older than `staleFactor x interval` are *unknown* (omitted), not
 *   served as current and not zero; a value may also carry its own expiry (the
 *   age of the underlying fact), which `freshen()` enforces at scrape time;
 * - ages use the monotonic clock; the wall clock only stamps the last success;
 * - timers are unref'd, cleared by `stop()`, which aborts work in progress and
 *   waits for it only for a bounded time and never throws.
 */

export const COLLECTOR_NAMES = [
  "shared_db",
  "host_sandbox",
  "host_network",
  "process",
  "readiness",
] as const
export type CollectorName = (typeof COLLECTOR_NAMES)[number]

export const COLLECTOR_LAST_SUCCESS =
  "peephole_collector_last_success_timestamp_seconds"
export const COLLECTOR_AGE = "peephole_collector_age_seconds"
export const COLLECTOR_RUNS = "peephole_collector_runs_total"
export const COLLECTOR_LAST_OK = "peephole_collector_last_run_ok"

export interface GaugeValue {
  readonly name: string
  readonly labels?: LabelValues
  readonly value: number
  /**
   * The value is unknown this many milliseconds after the collection (the
   * remaining life of the underlying fact), enforced by `freshen()`.
   */
  readonly expiresInMs?: number
}

export interface CollectorDefinition<T = unknown> {
  readonly name: CollectorName
  readonly intervalMs: number
  /** A run that has not finished by then is counted `timeout` and aborted; its slot is freed when the work really settles. */
  readonly timeoutMs: number
  /**
   * Reads the facts. May be async. Never touches the registry. `signal` is
   * aborted on timeout and on stop: work that holds a resource (a database
   * connection) must end when it fires.
   */
  readonly collect: (signal: AbortSignal) => T | Promise<T>
  /** Turns the facts into gauge values (pure). */
  readonly toGauges: (facts: T) => readonly GaugeValue[] | undefined
  /** The only gauges this collector may set: unset when their values go stale or are not reported. */
  readonly owned: readonly { name: string; labels?: LabelValues }[]
}

export interface CollectorRunnerOptions {
  readonly registry: MetricsRegistry
  readonly collectors: readonly CollectorDefinition<unknown>[]
  /** Monotonic milliseconds. */
  readonly now?: () => number
  /** Wall-clock milliseconds, for the last-success timestamp only. */
  readonly wallNow?: () => number
  /** A value older than this many intervals is unknown. Default 4. */
  readonly staleFactor?: number
  /** `stop()` waits at most this long for runs in progress. Default 2000. */
  readonly stopWaitMs?: number
  readonly initialDelayMs?: number
}

export interface CollectorRunner {
  start(): void
  /** Memory only: refreshes the age gauges and unsets stale values. Never throws. */
  freshen(): void
  stop(): Promise<void>
  /** Number of runs currently executing (tests and diagnostics). */
  readonly running: number
}

interface Expiry {
  readonly deadline: number
  readonly series: { name: string; labels?: LabelValues }
}

interface State {
  readonly definition: CollectorDefinition<unknown>
  readonly ownedKeys: ReadonlySet<string>
  timer: ReturnType<typeof setTimeout> | undefined
  /** The real work of the last started run, until it settles. */
  outstanding: Promise<unknown> | undefined
  lastSuccessAt: number | undefined
  /** Ends the wait of the run in progress (stop). */
  cancelWait: (() => void) | undefined
  /** Aborts the work of the run in progress. */
  abortWork: (() => void) | undefined
  readonly expiries: Map<string, Expiry>
}

/** Lets collectors of different fact types share one runner. */
export function eraseCollector<T>(
  definition: CollectorDefinition<T>,
): CollectorDefinition<unknown> {
  return definition as unknown as CollectorDefinition<unknown>
}

const seriesKey = (series: { name: string; labels?: LabelValues }): string =>
  `${series.name}|${JSON.stringify(Object.entries(series.labels ?? {}).sort())}`

export function createCollectorRunner(
  options: CollectorRunnerOptions,
): CollectorRunner {
  const registry = options.registry
  const now = options.now ?? (() => performance.now())
  const wallNow = options.wallNow ?? (() => Date.now())
  const staleFactor = options.staleFactor ?? 4
  const stopWaitMs = options.stopWaitMs ?? 2_000
  const initialDelayMs = options.initialDelayMs ?? 0
  let started = false
  let stopped = false

  const gaugeNames = new Set(
    registry.definitions
      .filter((definition) => definition.type === "gauge")
      .map((definition) => definition.name),
  )

  const states: State[] = options.collectors.map((definition) => {
    if (
      !Number.isFinite(definition.intervalMs) ||
      definition.intervalMs <= 0 ||
      !Number.isFinite(definition.timeoutMs) ||
      definition.timeoutMs <= 0 ||
      definition.timeoutMs >= definition.intervalMs
    )
      throw new Error("METRICS_COLLECTOR_TIMING")
    const ownedKeys = new Set(definition.owned.map(seriesKey))
    // an owned series that is not a gauge of the catalogue is a programming error, found at construction
    for (const series of definition.owned)
      if (!gaugeNames.has(series.name))
        throw new Error("METRICS_COLLECTOR_OWNED")
    return {
      definition,
      ownedKeys,
      timer: undefined,
      outstanding: undefined,
      lastSuccessAt: undefined,
      cancelWait: undefined,
      abortWork: undefined,
      expiries: new Map(),
    }
  })

  const count = (name: CollectorName, result: "ok" | "error" | "timeout") => {
    registry.inc(COLLECTOR_RUNS, { collector: name, result })
  }

  /**
   * All or nothing. Returns false (and changes nothing) unless every value
   * names an owned gauge once, is finite and non-negative, and the registry
   * accepts the whole step.
   */
  const commit = (state: State, facts: unknown): boolean => {
    const { definition } = state
    let values: readonly GaugeValue[] | undefined
    try {
      values = definition.toGauges(facts)
    } catch {
      return false
    }
    if (values === undefined) return false
    const reported = new Set<string>()
    for (const item of values) {
      const key = seriesKey(item)
      if (
        !state.ownedKeys.has(key) ||
        reported.has(key) ||
        !gaugeNames.has(item.name) ||
        typeof item.value !== "number" ||
        !Number.isFinite(item.value) ||
        item.value < 0 ||
        (item.expiresInMs !== undefined &&
          (!Number.isFinite(item.expiresInMs) || item.expiresInMs < 0))
      )
        return false
      reported.add(key)
    }
    // a successful run that does not report an owned series makes it unknown
    const unsets = definition.owned.filter(
      (series) => !reported.has(seriesKey(series)),
    )
    if (!registry.commitGauges(values, unsets)) return false
    const at = now()
    state.expiries.clear()
    for (const item of values)
      if (item.expiresInMs !== undefined)
        state.expiries.set(seriesKey(item), {
          deadline: at + item.expiresInMs,
          series: { name: item.name, labels: item.labels },
        })
    return true
  }

  const run = async (state: State): Promise<void> => {
    const { definition } = state
    const controller = new AbortController()
    state.abortWork = () => controller.abort()
    let cancelled = false
    let work: Promise<{ ok: true; facts: unknown } | { ok: false }>
    try {
      work = Promise.resolve(definition.collect(controller.signal)).then(
        (facts) => ({ ok: true as const, facts }),
        () => ({ ok: false as const }),
      )
    } catch {
      work = Promise.resolve({ ok: false as const })
    }
    const tracked: Promise<unknown> = work.finally(() => {
      if (state.outstanding === tracked) state.outstanding = undefined
    })
    state.outstanding = tracked

    let timer: ReturnType<typeof setTimeout> | undefined
    const outcome = await Promise.race([
      work,
      new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), definition.timeoutMs)
        timer.unref()
      }),
      new Promise<"cancelled">((resolve) => {
        state.cancelWait = () => {
          cancelled = true
          resolve("cancelled")
        }
      }),
    ])
    clearTimeout(timer)
    state.cancelWait = undefined
    if (outcome === "timeout") {
      // the work itself is told to end; the slot frees when it really has
      controller.abort()
    }
    state.abortWork = undefined
    if (cancelled || stopped || outcome === "cancelled") return

    const name = definition.name
    if (outcome === "timeout") {
      count(name, "timeout")
      registry.set(COLLECTOR_LAST_OK, { collector: name }, 0)
      return
    }
    if (outcome.ok && commit(state, outcome.facts)) {
      state.lastSuccessAt = now()
      registry.set(
        COLLECTOR_LAST_SUCCESS,
        { collector: name },
        Math.floor(wallNow() / 1000),
      )
      registry.set(COLLECTOR_LAST_OK, { collector: name }, 1)
      count(name, "ok")
      return
    }
    registry.set(COLLECTOR_LAST_OK, { collector: name }, 0)
    count(name, "error")
  }

  const schedule = (state: State, delayMs: number): void => {
    if (stopped) return
    state.timer = setTimeout(() => void tick(state), delayMs)
    state.timer.unref()
  }

  const tick = async (state: State): Promise<void> => {
    state.timer = undefined
    if (stopped) return
    // An earlier run is still unfinished (it timed out or is slow): start nothing.
    if (state.outstanding === undefined) {
      try {
        await run(state)
      } catch {
        // a collector can never end the process or the timer chain
      }
    }
    schedule(state, state.definition.intervalMs)
  }

  return {
    start() {
      if (started || stopped) return
      started = true
      for (const state of states) schedule(state, initialDelayMs)
    },
    freshen() {
      try {
        const at = now()
        for (const state of states) {
          const { name, intervalMs, owned } = state.definition
          if (state.lastSuccessAt === undefined) continue
          const ageMs = Math.max(0, at - state.lastSuccessAt)
          registry.set(COLLECTOR_AGE, { collector: name }, ageMs / 1000)
          if (ageMs > staleFactor * intervalMs) {
            for (const series of owned)
              registry.unset(series.name, series.labels)
            state.expiries.clear()
            continue
          }
          // values whose underlying fact has outlived its own limit
          for (const [key, expiry] of state.expiries)
            if (at > expiry.deadline) {
              registry.unset(expiry.series.name, expiry.series.labels)
              state.expiries.delete(key)
            }
        }
      } catch {
        // metrics never throw into the scrape
      }
    },
    async stop() {
      if (stopped) return
      stopped = true
      const pending: Promise<unknown>[] = []
      for (const state of states) {
        if (state.timer !== undefined) clearTimeout(state.timer)
        state.timer = undefined
        // end the work itself (closes a database connection), then the wait
        state.abortWork?.()
        state.cancelWait?.()
        if (state.outstanding !== undefined) pending.push(state.outstanding)
      }
      if (pending.length === 0) return
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        Promise.allSettled(pending),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, stopWaitMs)
          timer.unref()
        }),
      ])
      clearTimeout(timer)
    },
    get running() {
      return states.filter((state) => state.outstanding !== undefined).length
    },
  }
}
