/**
 * What a worker loop reports about itself, for readiness only. Every call is
 * made through `notifyActivity`, so an observer that throws can never change
 * what a loop does (the same rule as the structured worker log).
 */
export interface WorkerLoopActivity {
  /** The loop's run function started. */
  started(): void
  /** About to ask the queue for work; `pollIntervalMs` is the loop's idle wait. */
  polling(pollIntervalMs: number): void
  /** A lease was granted; `leaseMs` is its duration. */
  leaseStarted(leaseMs: number): void
  /** A lease renewal succeeded. */
  leaseRenewed(): void
  /** The lease ended (acknowledged, released or failed). */
  leaseFinished(): void
  /** Shutdown was requested; the loop finishes its current lease. */
  draining(): void
  /** The run function returned. */
  stopped(): void
}

export function notifyActivity(action: () => void): void {
  try {
    action()
  } catch {
    // readiness bookkeeping must never affect a worker loop
  }
}

export type WorkerLoopState =
  "starting" | "idle" | "busy" | "draining" | "stopped"

const DEFAULT_IDLE_STALE_MS = 15_000
const IDLE_SLACK_MS = 5_000

/**
 * Tracks one loop. `healthy()` is the readiness rule:
 * - idle/starting: the last poll must be younger than 3 poll intervals + 5 s;
 * - busy: a lease is held, and its renewals (every leaseMs/3, performed by the
 *   loop anyway) are the heartbeat: healthy while the last renewal or the
 *   lease start is younger than the lease duration. A job that runs for hours
 *   stays healthy as long as renewals arrive; a blocked event loop stops them;
 * - draining: shutdown in progress, healthy;
 * - stopped: healthy only if it was draining first (unexpected stop = failure).
 */
export class WorkerLoopActivityTracker implements WorkerLoopActivity {
  private current: WorkerLoopState = "starting"
  private progressAt: number
  private idleStaleMs = DEFAULT_IDLE_STALE_MS
  private busyStaleMs = Number.POSITIVE_INFINITY
  private wasDraining = false

  constructor(private readonly now: () => number = () => performance.now()) {
    this.progressAt = this.now()
  }

  get state(): WorkerLoopState {
    return this.current
  }

  started(): void {
    if (this.current === "starting") this.progressAt = this.now()
  }

  polling(pollIntervalMs: number): void {
    if (Number.isFinite(pollIntervalMs) && pollIntervalMs > 0) {
      this.idleStaleMs = 3 * pollIntervalMs + IDLE_SLACK_MS
    }
    if (this.current === "draining" || this.current === "stopped") return
    this.current = "idle"
    this.progressAt = this.now()
  }

  leaseStarted(leaseMs: number): void {
    if (Number.isFinite(leaseMs) && leaseMs > 0) this.busyStaleMs = leaseMs
    if (this.current === "draining" || this.current === "stopped") return
    this.current = "busy"
    this.progressAt = this.now()
  }

  leaseRenewed(): void {
    this.progressAt = this.now()
  }

  leaseFinished(): void {
    if (this.current === "busy") this.current = "idle"
    this.progressAt = this.now()
  }

  draining(): void {
    if (this.current !== "stopped") {
      this.current = "draining"
      this.wasDraining = true
    }
  }

  stopped(): void {
    this.current = "stopped"
  }

  healthy(): boolean {
    switch (this.current) {
      case "draining":
        return true
      case "stopped":
        return this.wasDraining
      case "busy":
        return this.now() - this.progressAt <= this.busyStaleMs
      default:
        return this.now() - this.progressAt <= this.idleStaleMs
    }
  }
}
