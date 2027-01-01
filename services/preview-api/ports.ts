import type {
  BuildPlan,
  PreviewArtifactReference,
  PreviewJob,
  PreviewRequester,
  PreviewRepositoryRef,
  QueuedPreviewJob,
} from "../../types/preview"
import type { PreviewTarget } from "../../types/target"

export interface StoredPreviewJob extends PreviewJob {
  requesterId: string
}

export interface PreviewPlanResolver {
  resolve(
    repository: PreviewRepositoryRef,
    contractVersion: string,
    target: PreviewTarget,
  ): Promise<BuildPlan | null>
}

/**
 * What a terminal update reports to its optional observer: the job really moved
 * from an active status to `ready` or `failed` in this update and the change
 * is committed. Never given for a no-op, a replay of a terminal job, a
 * rejected transition or a rolled-back update.
 */
export interface PreviewJobTerminalTransition {
  readonly result: "ready" | "failed"
  /**
   * Admission to this terminal state on the database clock only (the queue
   * row's own creation time against the statement's clock), so no application
   * clock is mixed in. Absent when the store cannot tell (no queue row, a store
   * without a database clock): unknown, never a made-up 0.
   */
  readonly elapsedMs?: number
}

export type PreviewJobTerminalObserver = (
  transition: PreviewJobTerminalTransition,
) => void

/**
 * End-to-end result of one preview job, for metrics (M6): `ready_hit` the job
 * was admitted as a cache hit (observed at admission), `ready_miss` a job that
 * was queued and then became ready (a build, or a cache reuse by the worker),
 * `failed` a job that became failed for any reason (including its deadline).
 */
export type PreviewLatencyResult = "ready_hit" | "ready_miss" | "failed"

export interface PreviewLatencyObserver {
  /** `elapsedMs` absent means unknown; it is never replaced by 0. */
  record(result: PreviewLatencyResult, elapsedMs?: number): void
}

/**
 * The queue lease a worker attempt holds: its worker id and the attempt number the queue gave it. A fenced state
 * change is applied only while the queue row of the job is leased by exactly this worker and attempt and its
 * lease has not expired on the database clock (checked in the same transaction as the change).
 */
export interface LeaseFence {
  readonly workerId: string
  readonly attempt: number
}

export interface PreviewJobUpdateOptions {
  readonly fence?: LeaseFence
  /**
   * Published in the SAME transaction as the update (only when the store says it does so, see
   * `atomicMappingPublish`): the cache mapping of the build whose `ready` transition this is.
   */
  readonly publishMapping?: {
    readonly cacheKey: string
    readonly artifactId: string
    readonly expiresAt: Date
  }
}

export interface PreviewJobStore {
  /** True when `update` writes `publishMapping` itself, atomically with the job; the caller must then not call the cache. */
  readonly atomicMappingPublish?: boolean
  get(jobId: string): Promise<StoredPreviewJob | null>
  getByIdempotencyKey(
    requesterId: string,
    idempotencyKey: string,
  ): Promise<{ requestFingerprint: string; job: StoredPreviewJob } | null>
  createOrGet(input: {
    requesterId: string
    idempotencyKey: string
    requestFingerprint: string
    job: StoredPreviewJob
  }): Promise<{ created: boolean; job: StoredPreviewJob; enqueued?: boolean }>
  /**
   * `onTerminal` is optional observability: called at most once, after the
   * update committed, only for a real active -> ready|failed transition. It
   * adds no query, cannot change the stored job or the returned value, and an
   * exception it throws is swallowed.
   */
  update(
    jobId: string,
    update: (current: StoredPreviewJob) => StoredPreviewJob,
    onTerminal?: PreviewJobTerminalObserver,
    options?: PreviewJobUpdateOptions,
  ): Promise<StoredPreviewJob>
}

/** Statuses from which a job has not finished yet. */
export const ACTIVE_JOB_STATUSES: ReadonlySet<StoredPreviewJob["status"]> =
  new Set(["queued", "fetching", "installing", "building", "publishing"])

/** The terminal transition of an update, or undefined when it was not one. */
export function terminalTransitionOf(
  before: StoredPreviewJob["status"],
  after: StoredPreviewJob["status"],
): PreviewJobTerminalTransition["result"] | undefined {
  if (!ACTIVE_JOB_STATUSES.has(before)) return undefined
  return after === "ready" || after === "failed" ? after : undefined
}

/** Calls an observer so that nothing it does can reach the caller. */
export function notifyTerminal(
  observer: PreviewJobTerminalObserver | undefined,
  transition: PreviewJobTerminalTransition,
): void {
  if (!observer) return
  try {
    observer(transition)
  } catch {
    // observability never changes a job's outcome
  }
}

export interface PreviewQueue {
  enqueue(job: QueuedPreviewJob): Promise<void>
  cancel(jobId: string): Promise<void>
}

export interface PreviewQueueLease {
  job: QueuedPreviewJob
  attempts: number
  /**
   * Milliseconds the job was runnable but waiting for a worker, measured by
   * the queue on its own clock (never a worker's) when it granted this lease. Absent when the
   * queue cannot tell (never a guessed zero).
   * - first attempt: time since the job was enqueued;
   * - retry after `release`: time since the retry became available, so the
   *   intentional retry delay is not counted as queue pressure;
   * - recovery of an expired lease: time since that lease expired.
   * Non-negative and finite whenever present. Observability only: it must
   * never influence leasing, ordering or job outcome.
   */
  queueWaitMs?: number
}

export interface PreviewQueueConsumer {
  lease(
    workerId: string,
    now: Date,
    leaseMs: number,
  ): Promise<PreviewQueueLease | null>
  acknowledge(
    jobId: string,
    workerId: string,
    attempt: number,
  ): Promise<boolean>
  release(
    jobId: string,
    workerId: string,
    availableAt: Date,
    attempt: number,
  ): Promise<boolean>
  renew(
    jobId: string,
    workerId: string,
    attempt: number,
    leaseMs: number,
  ): Promise<boolean>
}

export interface PreviewArtifactCache {
  get(
    cacheKey: string,
    now: Date,
  ): Promise<{ artifactId: string; expiresAt: Date } | null>
  put(cacheKey: string, artifactId: string, expiresAt: Date): Promise<void>
}

export interface PreviewArtifactSigner {
  sign(
    artifactId: string,
    jobId: string,
    expiresAt: Date,
  ): Promise<PreviewArtifactReference>
}

export interface PreviewQuota {
  consume(
    requester: PreviewRequester,
    repository: PreviewRepositoryRef,
    now: Date,
  ): Promise<{ allowed: true } | { allowed: false; retryAfterSeconds: number }>
}
