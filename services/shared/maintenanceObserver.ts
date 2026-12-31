/**
 * What the production maintenance tick reports to metrics (docs/METRICS_DESIGN.md
 * 6.5). The tick starts every task at once and `Promise.all`s them; tracking a
 * task only watches its promise, so rejections, ordering and values reach the
 * tick exactly as before. When there is no observer the original promise is
 * returned unchanged.
 */
export const MAINTENANCE_TASKS = [
  "container",
  "network",
  "secret",
  "artifact_host",
  "cache_purge",
  "database",
  "credential",
  "user_env",
  "user_env_sweep",
] as const
export type MaintenanceTask = (typeof MAINTENANCE_TASKS)[number]
export type MaintenanceResult = "ok" | "error"

export interface MaintenanceObserver {
  /** One task finished: ok when it resolved (and, for the cache purge, did not log a failure), error when it rejected. */
  ran(task: MaintenanceTask, result: MaintenanceResult): void
  /** How many items a *successful* run actually removed (never the number of attempts). */
  reaped(task: MaintenanceTask, count: number): void
}

/**
 * The number of items a reaper reports it removed: the length of the list of
 * removed ids, or a count. Anything else (void, null, an unknown shape) is
 * undefined: not measured, never 0.
 */
export function reapedCount(value: unknown): number | undefined {
  if (Array.isArray(value)) return value.length
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
    return value
  return undefined
}

export interface TrackOptions<T> {
  /** Defaults to ok for a resolved promise. */
  readonly result?: (value: T) => MaintenanceResult
  /** Defaults to reapedCount; return undefined when the task reports no count. */
  readonly reaped?: (value: T) => number | undefined
}

export function trackMaintenance<T>(
  observer: MaintenanceObserver | undefined,
  task: MaintenanceTask,
  promise: Promise<T>,
  options: TrackOptions<T> = {},
): Promise<T> {
  if (observer === undefined) return promise
  return promise.then(
    (value) => {
      try {
        const result = options.result?.(value) ?? "ok"
        observer.ran(task, result)
        if (result === "ok") {
          const count = (options.reaped ?? reapedCount)(value)
          if (count !== undefined) observer.reaped(task, count)
        }
      } catch {
        // metrics never change what a maintenance task returns
      }
      return value
    },
    (error: unknown) => {
      try {
        observer.ran(task, "error")
      } catch {
        // see above
      }
      throw error
    },
  )
}
