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

export interface PreviewJobStore {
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
  update(
    jobId: string,
    update: (current: StoredPreviewJob) => StoredPreviewJob,
  ): Promise<StoredPreviewJob>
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
