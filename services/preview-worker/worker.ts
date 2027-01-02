import type { PreviewJobErrorCode, QueuedPreviewJob } from "../../types/preview"
import { validateBuildPlan } from "../../core/preview/buildAdapters"
import { RunnerDiskLimitError } from "./local/commandRunner"
import {
  DEFAULT_ARCHIVE_LIMITS,
  DEFAULT_OUTPUT_LIMITS,
  validateFetchedArchive,
  validateResolvedOutput,
  type ArchiveLimits,
  type OutputLimits,
} from "../../core/runner/archivePolicy"
import type { PreviewControlPlane } from "../preview-api/controlPlane"
import { isLeaseLost } from "../preview-api/errors"
import type { LeaseFence } from "../preview-api/ports"
import { DEFAULT_RUNNER_TIMEOUTS } from "../../core/runner/runnerLimits"
import {
  AdmissionError,
  admissionCutoff,
  type AdmissionToken,
  type ResourceAdmissionGate,
} from "./resourceAdmission"
import type {
  ArtifactPublisher,
  BuildExecutor,
  DependencyInstaller,
  OutputResolver,
  PreviewWorkspace,
  SandboxProvisioner,
  SourceArchiveFetcher,
} from "./ports"
import {
  createWorkerJobLogger,
  type WorkerLogEvent,
  type WorkerLogPhase,
} from "./workerLog"

type WorkerJobLogger = ReturnType<typeof createWorkerJobLogger>

export interface PreviewJobWorkerOptions {
  log?: (event: WorkerLogEvent) => void
  monotonicNow?: () => number
  archiveLimits?: ArchiveLimits
  outputLimits?: OutputLimits
  cancellationPollMs?: number
  totalJobTimeoutMs?: number
  /** Explicitly injected test/experimental policy; production does not configure it. */
  admission?: {
    gate: ResourceAdmissionGate
    now: () => number
    waitBudgetMs: number
    minimumExecutionMs: number
    retryDelayMs: number
    diskBytes: number
    memoryBytes: number
    isCleanDiskShortage: (error: unknown) => boolean
  }
  cleanup?: (job: QueuedPreviewJob) => void | Promise<void>
}

/**
 * What a run reports to its caller besides "done": `lease_lost` means the run ended because the queue lease it relied on
 * is no longer held (another attempt owns the row, or it expired). The caller must not acknowledge it: the job is not
 * finished, and whoever holds or recovers the lease decides its fate.
 */
export type PreviewJobRunResult = "lease_lost" | void

export interface PreviewJobRunOptions {
  /**
   * The queue lease (worker id and attempt) this run works under. Every state change the worker makes is
   * applied only while that lease is held on the database (docs/SINGLEFLIGHT_DESIGN.md 5.4); when it is not,
   * the run stops quietly and writes nothing. Absent (tests, the in-memory queue): no fencing.
   */
  fence?: LeaseFence
  signal?: AbortSignal
  leaseUncertain?: AbortSignal
  recovered?: boolean
  abandon?: boolean
  queueWaitMs?: number
}

export class PreviewJobWorker {
  private readonly archiveLimits: ArchiveLimits
  private readonly outputLimits: OutputLimits

  constructor(
    private readonly controlPlane: PreviewControlPlane,
    private readonly archiveFetcher: SourceArchiveFetcher,
    private readonly sandbox: SandboxProvisioner,
    private readonly installer: DependencyInstaller,
    private readonly builder: BuildExecutor,
    private readonly outputResolver: OutputResolver,
    private readonly publisher: ArtifactPublisher,
    private readonly options: PreviewJobWorkerOptions = {},
  ) {
    this.archiveLimits = options.archiveLimits ?? DEFAULT_ARCHIVE_LIMITS
    this.outputLimits = options.outputLimits ?? DEFAULT_OUTPUT_LIMITS
  }

  async run(
    queued: QueuedPreviewJob,
    options: PreviewJobRunOptions = {},
  ): Promise<PreviewJobRunResult> {
    options.signal?.throwIfAborted()
    let admitted: boolean
    try {
      admitted = await this.controlPlane.startWorkerJob(
        queued.jobId,
        options.recovered,
        options.abandon,
        options.fence,
      )
    } catch (error) {
      // the lease is gone before the run began: another attempt owns the job, this one touches nothing
      if (isLeaseLost(error)) return "lease_lost"
      throw error
    }
    if (!admitted) return
    const log = createWorkerJobLogger(queued.jobId, {
      sink: this.options.log,
      now: this.options.monotonicNow,
    })
    log.jobStarted(options.queueWaitMs)
    const startedAt = log.now()
    const admission = this.options.admission
    const totalMs =
      this.options.totalJobTimeoutMs ??
      DEFAULT_RUNNER_TIMEOUTS.totalJobTimeoutMs
    const admissionJobStart = admission?.now()
    let workspace: PreviewWorkspace | undefined
    let admissionToken: AdmissionToken | undefined
    const controller = new AbortController()
    const signal = options.signal
      ? AbortSignal.any([options.signal, controller.signal])
      : controller.signal
    let timedOut = false
    let stopped = false
    let poll: ReturnType<typeof setTimeout> | undefined
    let checking: Promise<void> | undefined
    const timeout = setTimeout(() => {
      timedOut = true
      controller.abort(new Error("Preview job exceeded its total time limit."))
    }, totalMs)
    timeout.unref()
    const check = async () => {
      try {
        if (
          !(await this.controlPlane.isWorkerJobActive(
            queued.jobId,
            options.fence,
          ))
        )
          controller.abort()
      } catch {
        // Losing contact with the control plane must stop untrusted execution.
        controller.abort(new Error("Preview control plane unavailable."))
      }
      if (!stopped && !signal.aborted) schedule()
    }
    const schedule = () => {
      poll = setTimeout(() => {
        checking = check()
      }, this.options.cancellationPollMs ?? 500)
      poll.unref()
    }
    schedule()
    try {
      const plan = validateBuildPlan(queued.plan)
      if (!sameRepository(queued.repository, plan.repository)) {
        throw new Error("Queued repository and build plan do not match.")
      }
      // An identical build may have finished since this job was admitted as a miss;
      // reuse it before spending a sandbox, rootfs copy, install and build.
      signal.throwIfAborted() // a lost lease must not complete anything
      const reused = await this.controlPlane.completeFromCache(
        queued.jobId,
        options.fence,
      )
      log.cacheRecheck(reused ? "reused" : "miss")
      if (reused) {
        log.jobCompleted(startedAt)
        return
      }
      signal.throwIfAborted()
      // Cancelled or expired jobs must not cost a sandbox: isWorkerJobActive also applies
      // the job deadline, which startWorkerJob does not.
      if (
        !(await this.controlPlane.isWorkerJobActive(
          queued.jobId,
          options.fence,
        ))
      )
        return
      if (admission && admissionJobStart !== undefined) {
        const deadline = admissionJobStart + totalMs
        const waitDeadline = admission.now() + admission.waitBudgetMs
        const timing = {
          deadline,
          waitDeadline,
          minimumExecutionMs: admission.minimumExecutionMs,
        }
        const cutoff = admissionCutoff(timing)
        for (;;) {
          admissionToken = await admission.gate.acquire({
            diskBytes: admission.diskBytes,
            memoryBytes: admission.memoryBytes,
            ...timing,
            signal,
          })
          signal.throwIfAborted()
          if (
            !(await this.controlPlane.isWorkerJobActive(
              queued.jobId,
              options.fence,
            ))
          )
            return
          signal.throwIfAborted()
          const filled = await this.controlPlane.completeFromCache(
            queued.jobId,
            options.fence,
          )
          if (filled) {
            log.cacheRecheck("reused")
            log.jobCompleted(startedAt)
            return
          }
          signal.throwIfAborted()
          if (
            !(await this.controlPlane.isWorkerAttemptActive(
              queued.jobId,
              options.fence,
            ))
          )
            return
          signal.throwIfAborted()
          const beforeAllocation = admission.now()
          if (beforeAllocation >= deadline) {
            timedOut = true
            throw new AdmissionError("timeout")
          }
          if (beforeAllocation >= cutoff) throw new AdmissionError("timeout")
          admissionToken.assertCanAllocate()
          const allocationStartedAt = log.now()
          try {
            workspace = await this.sandbox.allocate(queued.jobId)
          } catch (error) {
            let cleanShortage = false
            try {
              cleanShortage = admission.isCleanDiskShortage(error) === true
            } catch {
              // An unclassifiable failure cannot establish safe cleanup.
            }
            admissionToken.release(cleanShortage)
            admissionToken = undefined
            if (!cleanShortage) throw error
            signal.throwIfAborted()
            const remaining = cutoff - admission.now()
            if (remaining <= 0) throw error
            await admissionRetryDelay(
              Math.min(admission.retryDelayMs, Math.ceil(remaining)),
              signal,
            )
            continue
          }
          admissionToken.markDiskDurable()
          log.sandboxAllocated(allocationStartedAt)
          break
        }
      } else {
        const allocationStartedAt = log.now()
        workspace = await this.sandbox.allocate(queued.jobId)
        log.sandboxAllocated(allocationStartedAt)
      }
      signal.throwIfAborted()
      await this.runPipeline(
        { ...queued, plan },
        workspace,
        signal,
        log,
        startedAt,
        options.fence,
      )
    } catch (error) {
      // A run that lost its lease is not a failed job: the attempt that holds the lease decides the job's fate.
      // Nothing is logged as a failure and nothing is written; the workspace is still cleaned in finally.
      if (isLeaseLost(error) || options.leaseUncertain?.aborted)
        return "lease_lost"
      const code: PreviewJobErrorCode = timedOut
        ? "RUNNER_TIMEOUT"
        : signal.aborted
          ? "RUNNER_UNAVAILABLE"
          : phaseErrorCode(error)
      // The failure is counted and logged only when it is really the outcome of this attempt: if the fence rejects the
      // failure update the lease was lost, the attempt that holds the lease decides, and no failure is reported here.
      try {
        await this.controlPlane.failWorkerJob(queued.jobId, code, options.fence)
      } catch (writeError) {
        if (isLeaseLost(writeError)) return "lease_lost"
        // any other persistence failure still counts (as before) and propagates to the queue so it is retried
        log.jobFailed(code, startedAt)
        throw writeError
      }
      log.jobFailed(code, startedAt)
    } finally {
      stopped = true
      clearTimeout(timeout)
      clearTimeout(poll)
      await checking
      await destroyAndRelease(workspace, log, admissionToken, () =>
        this.options.cleanup?.(queued),
      )
    }
  }

  private async runPipeline(
    queued: QueuedPreviewJob,
    workspace: PreviewWorkspace,
    signal: AbortSignal,
    log: WorkerJobLogger,
    startedAt: number,
    fence?: LeaseFence,
  ): Promise<void> {
    const { jobId, plan } = queued
    const timed = async <T>(
      phase: WorkerLogPhase,
      action: () => Promise<T>,
    ): Promise<T> => {
      const phaseStartedAt = log.now()
      let result: T
      try {
        result = await action()
      } catch (error) {
        log.phaseFinished(phase, "failed", phaseStartedAt)
        throw error
      }
      log.phaseFinished(phase, "ok", phaseStartedAt)
      return result
    }

    signal.throwIfAborted()
    const archive = await timed("fetch", async () => {
      const fetched = await runPhase("FETCH_FAILED", () =>
        this.archiveFetcher.fetch(queued.repository, signal),
      )
      runPhaseSync("FETCH_FAILED", () =>
        validateFetchedArchive(fetched, this.archiveLimits),
      )
      return fetched
    })

    if (plan.installCommand) {
      signal.throwIfAborted()
      await this.controlPlane.markPhase(jobId, "installing", fence)
      await timed("install", () =>
        runPhase("INSTALL_FAILED", () =>
          this.installer.install(workspace, archive, plan, signal),
        ),
      )
    }

    if (plan.buildCommand) {
      signal.throwIfAborted()
      await this.controlPlane.markPhase(jobId, "building", fence)
      await timed("build", () =>
        runPhase("BUILD_FAILED", () =>
          this.builder.build(workspace, plan, signal),
        ),
      )
    }

    signal.throwIfAborted()
    await this.controlPlane.markPhase(jobId, "publishing", fence)
    const published = await timed("publish", async () => {
      const output = await runPhase("PUBLISH_FAILED", () =>
        this.outputResolver.resolve(workspace, plan, signal),
      )
      runPhaseSync("PUBLISH_FAILED", () =>
        validateResolvedOutput(output, this.outputLimits),
      )
      return runPhase("PUBLISH_FAILED", () =>
        this.publisher.publish(jobId, output, signal),
      )
    })

    signal.throwIfAborted()
    await this.controlPlane.complete(jobId, published.artifactId, fence)
    log.jobCompleted(startedAt)
  }
}

async function destroyAndRelease(
  workspace: PreviewWorkspace | undefined,
  log: WorkerJobLogger,
  token: AdmissionToken | undefined,
  cleanup: () => void | Promise<void>,
): Promise<void> {
  try {
    try {
      if (workspace) await destroyWorkspace(workspace, log)
    } finally {
      await cleanup()
    }
  } catch (error) {
    token?.release(false)
    throw error
  }
  token?.release(true)
}

function admissionRetryDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (!Number.isSafeInteger(ms) || ms < 1)
    throw new RangeError("Invalid admission retry delay")
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort)
      resolve()
    }, ms)
    const abort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    signal.addEventListener("abort", abort, { once: true })
    if (signal.aborted) abort()
  })
}

async function destroyWorkspace(
  workspace: PreviewWorkspace,
  log: WorkerJobLogger,
): Promise<void> {
  const cleanupStartedAt = log.now()
  try {
    await workspace.destroy()
  } catch (error) {
    log.cleanupFinished("failed", cleanupStartedAt)
    throw error
  }
  log.cleanupFinished("ok", cleanupStartedAt)
}

function sameRepository(
  left: QueuedPreviewJob["repository"],
  right: QueuedPreviewJob["repository"],
): boolean {
  return (
    left.repositoryId === right.repositoryId &&
    left.owner.toLowerCase() === right.owner.toLowerCase() &&
    left.name.toLowerCase() === right.name.toLowerCase() &&
    left.commitSha.toLowerCase() === right.commitSha.toLowerCase()
  )
}

class RunnerPhaseError extends Error {
  constructor(
    readonly code: PreviewJobErrorCode,
    cause: unknown,
  ) {
    super(
      cause instanceof Error ? cause.message : "Preview runner phase failed.",
    )
    this.name = "RunnerPhaseError"
  }
}

async function runPhase<T>(
  code: PreviewJobErrorCode,
  action: () => Promise<T>,
): Promise<T> {
  try {
    return await action()
  } catch (error) {
    throw new RunnerPhaseError(
      error instanceof RunnerDiskLimitError ? "RUNNER_DISK_LIMIT" : code,
      error,
    )
  }
}

function runPhaseSync<T>(code: PreviewJobErrorCode, action: () => T): T {
  try {
    return action()
  } catch (error) {
    throw new RunnerPhaseError(code, error)
  }
}

function phaseErrorCode(error: unknown): PreviewJobErrorCode {
  return error instanceof RunnerPhaseError ? error.code : "RUNNER_UNAVAILABLE"
}
