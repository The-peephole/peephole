import type {
  PreviewQueueConsumer,
  PreviewQueueLease,
} from "../preview-api/ports"
import type { QueuedPreviewJob } from "../../types/preview"
import type { PreviewJobRunOptions, PreviewJobRunResult } from "./worker"
import {
  notifyActivity,
  type WorkerLoopActivity,
} from "../shared/workerActivity"
import { createWorkerJobLogger } from "./workerLog"
import type { WorkerLogEvent, WorkerLogLeaseOutcome } from "./workerLog"

export interface PreviewJobExecutor {
  run(
    job: QueuedPreviewJob,
    options?: PreviewJobRunOptions,
  ): Promise<PreviewJobRunResult>
}

export interface PreviewWorkerLoopOptions {
  workerId: string
  leaseMs?: number
  pollIntervalMs?: number
  retryDelayMs?: number
  maxAttempts?: number
  now?: () => Date
  wait?: (milliseconds: number, signal: AbortSignal) => Promise<void>
  onError?: (error: unknown) => void
  log?: (event: WorkerLogEvent) => void
  monotonicNow?: () => number
  /** Readiness bookkeeping only; never affects the loop. */
  activity?: WorkerLoopActivity
}

const DEFAULT_LEASE_MS = 210_000
const DEFAULT_POLL_INTERVAL_MS = 1_000
const DEFAULT_RETRY_DELAY_MS = 5_000

/**
 * Bridges a durable queue to PreviewJobWorker without coupling either side to
 * PostgreSQL. PreviewJobWorker owns job-state failures; this loop only retries
 * unexpected process/infrastructure failures that escape the worker.
 */
export class PreviewWorkerLoop {
  private readonly workerId: string
  private readonly leaseMs: number
  private readonly pollIntervalMs: number
  private readonly retryDelayMs: number
  private readonly maxAttempts: number
  private readonly now: () => Date
  private readonly wait: (
    milliseconds: number,
    signal: AbortSignal,
  ) => Promise<void>
  private readonly onError: (error: unknown) => void
  private readonly log: ((event: WorkerLogEvent) => void) | undefined
  private readonly monotonicNow: (() => number) | undefined
  private readonly activity: WorkerLoopActivity | undefined

  constructor(
    private readonly queue: PreviewQueueConsumer,
    private readonly worker: PreviewJobExecutor,
    options: PreviewWorkerLoopOptions,
  ) {
    this.workerId = validateWorkerId(options.workerId)
    this.maxAttempts = validateDuration(
      "maxAttempts",
      options.maxAttempts ?? 3,
      1,
      100,
    )
    this.leaseMs = validateDuration(
      "leaseMs",
      options.leaseMs ?? DEFAULT_LEASE_MS,
      1_000,
      900_000,
    )
    this.pollIntervalMs = validateDuration(
      "pollIntervalMs",
      options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
      10,
      60_000,
    )
    this.retryDelayMs = validateDuration(
      "retryDelayMs",
      options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS,
      0,
      60_000,
    )
    this.now = options.now ?? (() => new Date())
    this.wait = options.wait ?? waitForAbortableDelay
    this.onError = options.onError ?? (() => undefined)
    this.activity = options.activity
    this.log = options.log
    this.monotonicNow = options.monotonicNow
  }

  /** Returns true when a queue item was leased, including a released retry. */
  async runOnce(signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted()
    notifyActivity(() => this.activity?.polling(this.pollIntervalMs))
    const lease = await this.queue.lease(
      this.workerId,
      this.now(),
      this.leaseMs,
    )

    if (!lease) {
      return false
    }

    await this.executeLease(lease, signal)
    return true
  }

  async runUntilStopped(signal: AbortSignal): Promise<void> {
    const onAbort = () => notifyActivity(() => this.activity?.draining())
    notifyActivity(() => this.activity?.started())
    signal.addEventListener("abort", onAbort, { once: true })
    if (signal.aborted) onAbort()
    try {
      await this.runLoop(signal)
    } finally {
      signal.removeEventListener("abort", onAbort)
      notifyActivity(() => this.activity?.stopped())
    }
  }

  private async runLoop(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        const processed = await this.runOnce(signal)

        if (processed) {
          continue
        }
      } catch (error) {
        this.onError(error)
      }

      if (!signal.aborted) {
        await this.wait(this.pollIntervalMs, signal)
      }
    }
  }

  private async executeLease(
    lease: PreviewQueueLease,
    shutdown?: AbortSignal,
  ): Promise<void> {
    notifyActivity(() => this.activity?.leaseStarted(this.leaseMs))
    const controller = new AbortController()
    const signal = shutdown
      ? AbortSignal.any([shutdown, controller.signal])
      : controller.signal
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let renewal: Promise<void> | undefined
    const logger = createWorkerJobLogger(lease.job.jobId, {
      sink: this.log,
      now: this.monotonicNow,
    })
    const leaseStartedAt = logger.now()
    const recovered = lease.attempts > 1
    const abandon = lease.attempts > this.maxAttempts
    const renew = async () => {
      try {
        const renewed = await this.queue.renew(
          lease.job.jobId,
          this.workerId,
          lease.attempts,
          this.leaseMs,
        )
        logger.leaseRenewed(renewed ? "ok" : "lost", lease.attempts)
        if (renewed) notifyActivity(() => this.activity?.leaseRenewed())
        if (!renewed) controller.abort()
      } catch (error) {
        logger.leaseRenewed("error", lease.attempts)
        this.onError(error)
        controller.abort()
      }
      if (!stopped && !signal.aborted) schedule()
    }
    const schedule = () => {
      timer = setTimeout(
        () => {
          renewal = renew()
        },
        Math.floor(this.leaseMs / 3),
      )
      timer.unref()
    }
    schedule()
    try {
      logger.leaseAcquired(lease.attempts, recovered, abandon)
      const queueWaitMs = validQueueWait(lease.queueWaitMs)
      const result = await this.worker.run(lease.job, {
        // the lease this run works under: every state change is checked against it on the database
        fence: { workerId: this.workerId, attempt: lease.attempts },
        signal,
        leaseUncertain: controller.signal,
        recovered,
        abandon,
        ...(queueWaitMs === undefined ? {} : { queueWaitMs }),
      })
      // Do not acknowledge while an outstanding renewal might report loss.
      stopped = true
      clearTimeout(timer)
      await renewal
      if (result === "lease_lost" || controller.signal.aborted) {
        // The run ended because its lease is gone, not because the job is done. An acknowledge by owner and attempt would
        // delete the queue row of an unfinished job (it does not look at expiry), and nobody could recover it. The row
        // is left exactly as it is: its current holder, or the next worker after it expires, decides. Logged as the
        // existing "acknowledge_lost" outcome (the lease was lost); no acknowledge is sent.
        logger.leaseFinished("acknowledge_lost", leaseStartedAt, lease.attempts)
        return
      }
      const acknowledged = await this.queue.acknowledge(
        lease.job.jobId,
        this.workerId,
        lease.attempts,
      )
      logger.leaseFinished(
        acknowledged ? "acknowledged" : "acknowledge_lost",
        leaseStartedAt,
        lease.attempts,
      )
    } catch (error) {
      stopped = true
      clearTimeout(timer)
      await renewal
      if (controller.signal.aborted) {
        logger.leaseFinished("acknowledge_lost", leaseStartedAt, lease.attempts)
        throw error
      }
      const availableAt = new Date(this.now().getTime() + this.retryDelayMs)
      const releasing = this.queue.release(
        lease.job.jobId,
        this.workerId,
        availableAt,
        lease.attempts,
      )
      let outcome: WorkerLogLeaseOutcome
      try {
        outcome = (await releasing) ? "released" : "release_lost"
      } catch (releaseError) {
        outcome = "release_failed"
        logger.leaseFinished(outcome, leaseStartedAt, lease.attempts)
        this.onError(releaseError)
        throw error
      }
      logger.leaseFinished(outcome, leaseStartedAt, lease.attempts)
      throw error
    } finally {
      stopped = true
      notifyActivity(() => this.activity?.leaseFinished())
      clearTimeout(timer)
      await renewal
    }
  }
}

/**
 * The wait is observability only. A queue that reports something other than a
 * finite non-negative number is treated as "unknown"; it must never fail the
 * lease or be replaced by a made-up zero.
 */
function validQueueWait(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined
}

function validateWorkerId(workerId: string): string {
  if (!/^[a-z\d][a-z\d._-]{0,127}$/i.test(workerId)) {
    throw new Error("Preview worker id is invalid.")
  }

  return workerId
}

function validateDuration(
  name: string,
  value: number,
  minimum: number,
  maximum: number,
): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(
      `Preview worker ${name} must be between ${minimum} and ${maximum} milliseconds.`,
    )
  }

  return value
}

function waitForAbortableDelay(
  milliseconds: number,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve()
  }

  return new Promise((resolve) => {
    const timeout = setTimeout(finish, milliseconds)

    function finish() {
      clearTimeout(timeout)
      signal.removeEventListener("abort", finish)
      resolve()
    }

    signal.addEventListener("abort", finish, { once: true })
  })
}
