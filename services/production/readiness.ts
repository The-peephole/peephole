import type { WorkerLoopActivityTracker } from "../shared/workerActivity"

/**
 * Readiness of the production API (see docs/READINESS_DESIGN.md).
 *
 * Only a boolean leaves this module through `isReady()`: `/readyz` is public
 * and keeps its `{ ready }` body. Why a check failed is written to the log as
 * a single line of fixed check names, on a change only; never exception text,
 * paths, sizes, hosts or ids.
 */
export interface ReadinessCheck {
  /** Fixed internal name such as `database` or `workers.static`. */
  name: string
  run: () => boolean | Promise<boolean>
}

export interface ReadinessProbeOptions {
  checks: readonly ReadinessCheck[]
  /** A result is reused for this long. Default 2 s. */
  cacheMs?: number
  /** A check that has not answered by then counts as not ready. Default 1 s. */
  checkTimeoutMs?: number
  now?: () => number
  log?: (line: string) => void
}

const NAME = /^[a-z][a-z.]{0,39}$/

/**
 * What the probe last concluded for one check, as read by the metrics mirror
 * (docs/METRICS_DESIGN.md, S4). `unknown` means no evaluation has finished
 * for it yet (start-up): it is not "failing" and not "ok".
 */
export type ReadinessCheckState = "ok" | "failing" | "unknown"

export interface ReadinessCheckSnapshot {
  readonly name: string
  readonly state: ReadinessCheckState
  /** Milliseconds (probe clock) since that result, or undefined while unknown. */
  readonly ageMs: number | undefined
}

export interface ReadinessSnapshot {
  /** Shutdown has begun: the probe answers "not ready" whatever the checks said. */
  readonly shuttingDown: boolean
  /**
   * What `isReady()` would answer without running anything: false while
   * shutting down, the last overall result otherwise, `unknown` before the
   * first evaluation finished.
   */
  readonly ready: boolean | "unknown"
  readonly checks: readonly ReadinessCheckSnapshot[]
}

export class ReadinessProbe {
  private readonly checks: readonly ReadinessCheck[]
  private readonly cacheMs: number
  private readonly checkTimeoutMs: number
  private readonly now: () => number
  private readonly log: (line: string) => void
  private shuttingDown = false
  private cached: { at: number; ready: boolean } | undefined
  private evaluation: Promise<boolean> | undefined
  /** Runs that have not settled yet, at most one per check. */
  private readonly outstanding = new Map<string, Promise<boolean>>()
  private lastSignature: string | undefined
  /** Last result per check and overall; only ever written by `evaluate`. */
  private readonly lastResults = new Map<string, { ok: boolean; at: number }>()
  private lastReady: boolean | undefined

  constructor(options: ReadinessProbeOptions) {
    for (const check of options.checks) {
      if (!NAME.test(check.name)) {
        throw new Error(
          "Readiness check names must be short fixed identifiers.",
        )
      }
    }
    this.checks = options.checks
    this.cacheMs = options.cacheMs ?? 2_000
    this.checkTimeoutMs = options.checkTimeoutMs ?? 1_000
    this.now = options.now ?? (() => performance.now())
    this.log = options.log ?? ((line) => console.info(line))
  }

  /**
   * Called first thing when shutdown begins: from now on the answer is "not
   * ready" and a cached healthy result is discarded, so a poller sees the drain
   * immediately instead of up to `cacheMs` later.
   */
  setShuttingDown(): void {
    if (this.shuttingDown) return
    this.shuttingDown = true
    this.cached = undefined
    this.emit("[peephole] readiness: not ready (shutting down)")
  }

  async isReady(): Promise<boolean> {
    if (this.shuttingDown) return false
    const cached = this.cached
    if (cached && this.now() - cached.at < this.cacheMs) return cached.ready
    this.evaluation ??= this.evaluate().finally(() => {
      this.evaluation = undefined
    })
    const ready = await this.evaluation
    // An evaluation that was already running when shutdown began must not
    // report ready afterwards.
    return this.shuttingDown ? false : ready
  }

  /**
   * Read-only view of the last results. Runs no check, starts no timer, does
   * not touch the cache, the timeouts or the log, and returns fresh frozen
   * data, so nothing outside can change the probe through it.
   */
  snapshot(): ReadinessSnapshot {
    const now = this.now()
    return Object.freeze({
      shuttingDown: this.shuttingDown,
      ready: this.shuttingDown ? false : (this.lastReady ?? "unknown"),
      checks: Object.freeze(
        this.checks.map((check) => {
          const last = this.lastResults.get(check.name)
          return Object.freeze({
            name: check.name,
            state: (last === undefined
              ? "unknown"
              : last.ok
                ? "ok"
                : "failing") as ReadinessCheckState,
            ageMs: last === undefined ? undefined : Math.max(0, now - last.at),
          })
        }),
      ),
    })
  }

  private async evaluate(): Promise<boolean> {
    const results = await Promise.all(
      this.checks.map(async (check) => ({
        name: check.name,
        ok: await this.runCheck(check),
      })),
    )
    const failing = results.filter((r) => !r.ok).map((r) => r.name)
    const ready = failing.length === 0
    if (!this.shuttingDown) {
      const at = this.now()
      for (const result of results)
        this.lastResults.set(result.name, { ok: result.ok, at })
      this.lastReady = ready
      this.cached = { at, ready }
      const signature = failing.join(",")
      if (signature !== this.lastSignature) {
        this.lastSignature = signature
        this.emit(
          ready
            ? "[peephole] readiness: ready"
            : `[peephole] readiness: not ready (${signature})`,
        )
      }
    }
    return ready
  }

  private async runCheck(check: ReadinessCheck): Promise<boolean> {
    // An earlier run is still pending (it timed out): report not ready and do
    // not start another, so repeated requests cannot pile up unfinished work.
    if (this.outstanding.has(check.name)) return false
    const run = (async () => {
      try {
        return (await check.run()) === true
      } catch {
        return false
      }
    })()
    const tracked = run.finally(() => {
      this.outstanding.delete(check.name)
    })
    this.outstanding.set(check.name, tracked)
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), this.checkTimeoutMs)
    })
    try {
      return await Promise.race([tracked, timeout])
    } finally {
      clearTimeout(timer)
    }
  }

  private emit(line: string): void {
    try {
      this.log(line)
    } catch {
      // logging must never affect readiness
    }
  }
}

export function databaseCheck(
  pings: ReadonlyArray<() => Promise<boolean>>,
): ReadinessCheck {
  return {
    name: "database",
    run: async () => {
      for (const ping of pings) if (!(await ping())) return false
      return true
    },
  }
}

export function workerFamilyCheck(
  family: "static" | "backend" | "fullstack",
  trackers: readonly WorkerLoopActivityTracker[],
): ReadinessCheck | undefined {
  // Only families that production actually constructed are checked.
  if (trackers.length === 0) return undefined
  return {
    name: `workers.${family}`,
    run: () => trackers.every((tracker) => tracker.healthy()),
  }
}

export function diskCheck(
  disk: {
    hasAdmissionHeadroom?: (expectedOutsideBytes?: number) => Promise<boolean>
  },
  /** Bytes one real job reserves outside its image (as the provisioner does). */
  expectedOutsideBytes?: () => Promise<number>,
): ReadinessCheck | undefined {
  const probe = disk.hasAdmissionHeadroom
  if (!probe) return undefined
  return {
    name: "disk",
    run: async () =>
      probe.call(disk, expectedOutsideBytes ? await expectedOutsideBytes() : 0),
  }
}

/** Liveness of the periodic maintenance loop (reapers and purges). */
export class MaintenanceHeartbeat {
  private lastFinishedAt: number

  constructor(private readonly now: () => number = () => performance.now()) {
    this.lastFinishedAt = this.now()
  }

  tickFinished(): void {
    this.lastFinishedAt = this.now()
  }

  /** Read-only: milliseconds since the last tick finished (success or failure). */
  ageMs(): number {
    return Math.max(0, this.now() - this.lastFinishedAt)
  }

  /** `max(5 x interval, 10 min)` without a finished tick is a dead or hung loop. */
  healthy(intervalMs: number): boolean {
    const allowed = Math.max(5 * intervalMs, 10 * 60_000)
    return this.now() - this.lastFinishedAt <= allowed
  }
}

export function maintenanceCheck(
  heartbeat: MaintenanceHeartbeat,
  intervalMs: number,
): ReadinessCheck {
  return { name: "maintenance", run: () => heartbeat.healthy(intervalMs) }
}
