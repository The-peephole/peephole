import {
  LEGACY_PREVIEW_CONTRACT_VERSION,
  PREVIEW_CONTRACT_VERSION,
} from "../../types/analysis"
import type {
  BuildPlan,
  CreatePreviewJobRequest,
  PreviewJob,
  PreviewJobErrorCode,
  PreviewArtifactReference,
  PreviewJobStatus,
  PreviewRequester,
  PreviewRepositoryRef,
} from "../../types/preview"
import type { PreviewTarget } from "../../types/target"
import { validateBuildPlan } from "../../core/preview/buildAdapters"
import {
  InvalidBuildPlanError,
  createBuildCacheKey,
  validateRepositoryRef,
} from "../../core/preview/buildPlan"
import { isSafePreviewSourceRoot } from "../../core/preview/sourceRoot"
import { classifyGitHubUpstreamError } from "../../core/github/upstreamAvailability"
import { PreviewControlError } from "./errors"
import type {
  PreviewArtifactCache,
  PreviewArtifactSigner,
  PreviewJobStore,
  LeaseFence,
  PreviewJobTerminalObserver,
  PreviewLatencyObserver,
  PreviewPlanResolver,
  PreviewQueue,
  PreviewQuota,
  StoredPreviewJob,
} from "./ports"

const ACTIVE_STATUSES = new Set<PreviewJobStatus>([
  "queued",
  "fetching",
  "installing",
  "building",
  "publishing",
])

const TERMINAL_STATUSES = new Set<PreviewJobStatus>([
  "ready",
  "failed",
  "cancelled",
])

const NEXT_PHASES = new Map<PreviewJobStatus, Set<PreviewJobStatus>>([
  ["queued", new Set(["fetching"])],
  ["fetching", new Set(["installing", "building", "publishing"])],
  ["installing", new Set(["building"])],
  ["building", new Set(["publishing"])],
])

const SAFE_ERROR_MESSAGES: Record<PreviewJobErrorCode, string> = {
  FETCH_FAILED: "The repository source could not be fetched.",
  INSTALL_FAILED: "Dependencies could not be installed.",
  BUILD_FAILED: "The static build did not complete successfully.",
  PUBLISH_FAILED: "The static output could not be published.",
  RUNNER_TIMEOUT: "The preview job exceeded its time limit.",
  RUNNER_DISK_LIMIT: "The preview job exceeded its sandbox disk limit.",
  RUNNER_UNAVAILABLE: "No preview runner was available.",
  ARTIFACT_UNAVAILABLE: "The preview artifact is unavailable.",
}

export interface PreviewControlPlaneOptions {
  runnerVersion: string
  jobTimeoutMs?: number
  artifactTtlMs?: number
  now?: () => Date
  createId?: () => string
  /** Monotonic milliseconds, only for the duration of a cache-hit admission. */
  monotonicNow?: () => number
}

export interface CreatePreviewJobResult {
  created: boolean
  job: PreviewJob
}

export class PreviewControlPlane {
  private readonly jobTimeoutMs: number
  private readonly artifactTtlMs: number
  private readonly now: () => Date
  private readonly createId: () => string
  /** Passed to every store update that can finish a job; undefined when not observed. */
  private onTerminal: PreviewJobTerminalObserver | undefined
  private latencyObserver: PreviewLatencyObserver | undefined

  constructor(
    private readonly planResolver: PreviewPlanResolver,
    private readonly store: PreviewJobStore,
    private readonly queue: PreviewQueue,
    private readonly artifactCache: PreviewArtifactCache,
    private readonly artifactSigner: PreviewArtifactSigner,
    private readonly quota: PreviewQuota,
    private readonly options: PreviewControlPlaneOptions,
  ) {
    this.jobTimeoutMs = options.jobTimeoutMs ?? 15 * 60_000
    this.artifactTtlMs = options.artifactTtlMs ?? 60 * 60_000
    this.now = options.now ?? (() => new Date())
    this.createId = options.createId ?? (() => crypto.randomUUID())

    if (!/^[a-z\d._-]{1,64}$/i.test(options.runnerVersion)) {
      throw new Error("Runner version is invalid.")
    }
  }

  /**
   * Attaches the end-to-end latency observer (M6) after construction, because
   * the metrics runtime is composed after the control plane. Never called when
   * metrics are off: then no observer exists and no store update carries one.
   */
  setLatencyObserver(observer: PreviewLatencyObserver | undefined): void {
    this.latencyObserver = observer
    this.onTerminal = observer
      ? (transition) => {
          // a real active -> ready|failed transition, already committed
          try {
            const result =
              transition.result === "ready" ? "ready_miss" : "failed"
            if (transition.elapsedMs === undefined) observer.record(result)
            else observer.record(result, transition.elapsedMs)
          } catch {
            // observability never changes a job's outcome
          }
        }
      : undefined
  }

  async create(
    request: CreatePreviewJobRequest,
    idempotencyKey: string,
    requester: PreviewRequester,
  ): Promise<CreatePreviewJobResult> {
    validateRequester(requester)
    return this.createInternal(
      request,
      idempotencyKey,
      requester.subject,
      requester,
    )
  }

  /** Trusted worker-only entry point. Public full-stack admission already
   * spent quota with the real requester IP, so this path deliberately skips
   * quota while re-running all repository/plan/cache/store/queue checks. */
  async createForOrchestration(
    request: CreatePreviewJobRequest,
    idempotencyKey: string,
    requesterSubject: string,
  ): Promise<CreatePreviewJobResult> {
    validateRequesterSubject(requesterSubject)
    return this.createInternal(request, idempotencyKey, requesterSubject)
  }

  private async createInternal(
    request: CreatePreviewJobRequest,
    idempotencyKey: string,
    requesterSubject: string,
    quotaRequester?: PreviewRequester,
  ): Promise<CreatePreviewJobResult> {
    const admissionStartedAt = this.readMonotonic()
    const target = validateCreateInput(request, idempotencyKey)
    const requestFingerprint = await createRequestFingerprint(request, target)
    const existing = await this.store.getByIdempotencyKey(
      requesterSubject,
      idempotencyKey,
    )

    if (existing) {
      assertSameIdempotentRequest(
        existing.requestFingerprint,
        requestFingerprint,
      )
      return {
        created: false,
        job: toPublicJob(await this.refreshExpiry(existing.job)),
      }
    }

    const now = this.now()
    if (quotaRequester) {
      const quota = await this.quota.consume(
        quotaRequester,
        request.repository,
        now,
      )

      if (!quota.allowed) {
        throw new PreviewControlError(
          "RATE_LIMITED",
          "Preview job quota exceeded. Try again later.",
          429,
          quota.retryAfterSeconds,
        )
      }
    }

    let resolvedPlan: BuildPlan | null
    try {
      resolvedPlan = await this.planResolver.resolve(
        structuredClone(request.repository),
        request.contractVersion,
        structuredClone(target),
      )
    } catch (error) {
      throw (
        toUpstreamControlError(error, "preview admission", this.now) ?? error
      )
    }

    if (!resolvedPlan) {
      throw new PreviewControlError(
        "UNSUPPORTED_REPOSITORY",
        "This repository does not satisfy the native preview contract.",
        422,
      )
    }

    const plan = validateResolvedPlan(resolvedPlan, request, target)
    const cacheKey = await createBuildCacheKey(plan, this.options.runnerVersion)
    const cachedArtifact = await this.artifactCache.get(cacheKey, now)
    const id = this.createId()
    const initialExpiry = new Date(now.getTime() + this.jobTimeoutMs)
    let job: StoredPreviewJob = {
      id,
      requesterId: requesterSubject,
      repository: structuredClone(request.repository),
      plan,
      cacheKey,
      cacheStatus: cachedArtifact ? "hit" : "miss",
      status: cachedArtifact ? "ready" : "queued",
      artifact: null,
      errorCode: null,
      errorMessage: null,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      expiresAt: initialExpiry.toISOString(),
    }

    if (cachedArtifact) {
      const expiresAt = earlierDate(
        cachedArtifact.expiresAt,
        new Date(now.getTime() + this.artifactTtlMs),
      )
      job = {
        ...job,
        artifact: await this.artifactSigner.sign(
          cachedArtifact.artifactId,
          id,
          expiresAt,
        ),
        expiresAt: expiresAt.toISOString(),
      }
    }

    const persisted = await this.store.createOrGet({
      requesterId: requesterSubject,
      idempotencyKey,
      requestFingerprint,
      job,
    })

    if (
      persisted.created &&
      persisted.job.status === "queued" &&
      !persisted.enqueued
    ) {
      try {
        await this.queue.enqueue({
          jobId: persisted.job.id,
          repository: persisted.job.repository,
          plan: persisted.job.plan,
          cacheKey: persisted.job.cacheKey,
        })
      } catch {
        const failed = await this.fail(persisted.job.id, "RUNNER_UNAVAILABLE")
        return { created: true, job: failed }
      }
    }

    // A job admitted as a cache hit is ready from the start; only the request that
    // created it counts (an idempotent replay returns the existing job, created=false).
    if (persisted.created && persisted.job.status === "ready")
      this.observeAdmissionHit(admissionStartedAt)
    return { created: persisted.created, job: toPublicJob(persisted.job) }
  }

  private observeAdmissionHit(startedAt: number | undefined): void {
    const observer = this.latencyObserver
    if (!observer) return
    try {
      const finished = this.readMonotonic()
      const elapsed =
        startedAt !== undefined && finished !== undefined
          ? finished - startedAt
          : Number.NaN
      if (Number.isFinite(elapsed) && elapsed >= 0)
        observer.record("ready_hit", elapsed)
      else observer.record("ready_hit")
    } catch {
      // observability never changes a job's outcome
    }
  }

  /** Only read when observed; a failing clock gives undefined, never a made-up value. */
  private readMonotonic(): number | undefined {
    if (!this.latencyObserver) return undefined
    try {
      const value = (this.options.monotonicNow ?? (() => performance.now()))()
      return Number.isFinite(value) ? value : undefined
    } catch {
      return undefined
    }
  }

  async getForOrchestration(
    jobId: string,
    requesterSubject: string,
  ): Promise<PreviewJob> {
    validateRequesterSubject(requesterSubject)
    const job = await this.getOwnedJob(jobId, requesterSubject)
    return toPublicJob(await this.refreshExpiry(job))
  }

  async cancelForOrchestration(
    jobId: string,
    requesterSubject: string,
  ): Promise<PreviewJob> {
    validateRequesterSubject(requesterSubject)
    return this.cancelOwned(jobId, requesterSubject)
  }

  async get(jobId: string, requester: PreviewRequester): Promise<PreviewJob> {
    validateRequester(requester)
    const job = await this.getOwnedJob(jobId, requester.subject)
    return toPublicJob(await this.refreshExpiry(job))
  }

  async cancel(
    jobId: string,
    requester: PreviewRequester,
  ): Promise<PreviewJob> {
    validateRequester(requester)
    return this.cancelOwned(jobId, requester.subject)
  }

  private async cancelOwned(
    jobId: string,
    requesterSubject: string,
  ): Promise<PreviewJob> {
    const current = await this.getOwnedJob(jobId, requesterSubject)
    const refreshed = await this.refreshExpiry(current)

    if (refreshed.status === "cancelled") {
      return toPublicJob(refreshed)
    }

    if (!ACTIVE_STATUSES.has(refreshed.status)) {
      throw new PreviewControlError(
        "CONFLICT",
        `A ${refreshed.status} preview job cannot be cancelled.`,
        409,
      )
    }

    const updated = await this.store.update(jobId, (job) => {
      assertActive(job)
      return transition(job, "cancelled", this.now())
    })
    await this.queue.cancel(jobId).catch(() => undefined)
    return toPublicJob(updated)
  }

  async markPhase(
    jobId: string,
    status: "fetching" | "installing" | "building" | "publishing",
    fence?: LeaseFence,
  ): Promise<PreviewJob> {
    const updated = await this.store.update(
      jobId,
      (job) => {
        const allowed = NEXT_PHASES.get(job.status)

        if (!allowed?.has(status)) {
          throw invalidTransition(job.status, status)
        }

        return transition(job, status, this.now())
      },
      undefined,
      { fence },
    )

    return toPublicJob(updated)
  }

  /** Worker-only admission. Recovered partial builds fail safely; the user can rebuild. */
  async startWorkerJob(
    jobId: string,
    recovered = false,
    abandon = false,
    fence?: LeaseFence,
  ): Promise<boolean> {
    let started = false
    await this.store.update(
      jobId,
      (job) => {
        if (!ACTIVE_STATUSES.has(job.status)) return job
        if (abandon || (recovered && job.status !== "queued")) {
          return {
            ...transition(job, "failed", this.now()),
            errorCode: "RUNNER_UNAVAILABLE",
            errorMessage: SAFE_ERROR_MESSAGES.RUNNER_UNAVAILABLE,
          }
        }
        if (job.status !== "queued") return job
        started = true
        return transition(job, "fetching", this.now())
      },
      this.onTerminal,
      { fence },
    )
    return started
  }

  /**
   * Worker-only, called after startWorkerJob() and before any sandbox exists: another
   * request with the identical build plan may have completed since this job was admitted
   * as a cache miss. If a valid cached artifact exists, finish THIS job (same id, same
   * owner) from it, signing the artifact for this job exactly as admission does for a hit.
   *
   * Returns true only when the job is now `ready`. Every uncertainty falls back to a real
   * build (false): no cache entry, an expired one, or an artifact that cannot be signed
   * (e.g. its directory is gone). A job that was cancelled or expired in the meantime is
   * left as it is and reported as not completed. Persistence errors propagate so the
   * queue retries. The cache entry itself is never written or extended here.
   */
  async completeFromCache(jobId: string, fence?: LeaseFence): Promise<boolean> {
    const stored = await this.store.get(jobId)
    if (!stored) return false
    // A job past its own deadline is failed (RUNNER_TIMEOUT) here, not resurrected.
    const current = await this.refreshExpiry(stored, fence)
    if (current.status !== "fetching") return false

    const now = this.now()
    let cached: { artifactId: string; expiresAt: Date } | null
    let artifact: PreviewArtifactReference
    let expiresAt: Date
    try {
      cached = await this.artifactCache.get(current.cacheKey, now)
      if (!cached) return false
      expiresAt = earlierDate(
        cached.expiresAt,
        new Date(now.getTime() + this.artifactTtlMs),
      )
      if (expiresAt.getTime() <= now.getTime()) return false
      artifact = await this.artifactSigner.sign(
        cached.artifactId,
        current.id,
        expiresAt,
      )
    } catch {
      return false
    }

    let completed = false
    await this.store.update(
      jobId,
      (job) => {
        if (
          job.status !== "fetching" ||
          new Date(job.expiresAt).getTime() <= this.now().getTime()
        )
          return job
        completed = true
        return {
          ...transition(job, "ready", this.now()),
          artifact,
          expiresAt: expiresAt.toISOString(),
        }
      },
      this.onTerminal,
      { fence },
    )
    return completed
  }

  /** Poll persistent state so cancellation also works across API/worker processes. */
  async isWorkerJobActive(jobId: string, fence?: LeaseFence): Promise<boolean> {
    const job = await this.store.get(jobId)
    return (
      job !== null &&
      ACTIVE_STATUSES.has((await this.refreshExpiry(job, fence)).status)
    )
  }

  /** Revalidate a waiting attempt under the queue fence immediately before allocation. */
  async isWorkerAttemptActive(
    jobId: string,
    fence?: LeaseFence,
  ): Promise<boolean> {
    let active = false
    await this.store.update(
      jobId,
      (job) => {
        if (
          ACTIVE_STATUSES.has(job.status) &&
          new Date(job.expiresAt).getTime() <= this.now().getTime()
        ) {
          return {
            ...transition(job, "failed", this.now()),
            errorCode: "RUNNER_TIMEOUT",
            errorMessage: SAFE_ERROR_MESSAGES.RUNNER_TIMEOUT,
          }
        }
        active = ACTIVE_STATUSES.has(job.status)
        return job
      },
      this.onTerminal,
      { fence },
    )
    return active
  }

  async failWorkerJob(
    jobId: string,
    code: PreviewJobErrorCode,
    fence?: LeaseFence,
  ): Promise<void> {
    await this.store.update(
      jobId,
      (job) =>
        ACTIVE_STATUSES.has(job.status)
          ? {
              ...transition(job, "failed", this.now()),
              errorCode: code,
              errorMessage: SAFE_ERROR_MESSAGES[code],
            }
          : job,
      this.onTerminal,
      { fence },
    )
  }

  async fail(
    jobId: string,
    errorCode: PreviewJobErrorCode,
  ): Promise<PreviewJob> {
    const updated = await this.store.update(
      jobId,
      (job) => {
        assertActive(job)
        return {
          ...transition(job, "failed", this.now()),
          errorCode,
          errorMessage: SAFE_ERROR_MESSAGES[errorCode],
        }
      },
      this.onTerminal,
    )

    return toPublicJob(updated)
  }

  async complete(
    jobId: string,
    artifactId: string,
    fence?: LeaseFence,
  ): Promise<PreviewJob> {
    const now = this.now()
    const expiresAt = new Date(now.getTime() + this.artifactTtlMs)
    const current = await this.store.get(jobId)

    if (!current) {
      throw new PreviewControlError("NOT_FOUND", "Preview job not found.", 404)
    }

    if (current.status !== "publishing") {
      throw invalidTransition(current.status, "ready")
    }

    const artifact = await this.artifactSigner.sign(
      artifactId,
      current.id,
      expiresAt,
    )
    const updated = await this.store.update(
      jobId,
      (job) => {
        if (job.status !== "publishing") {
          throw invalidTransition(job.status, "ready")
        }

        return {
          ...transition(job, "ready", now),
          artifact,
          expiresAt: expiresAt.toISOString(),
        }
      },
      this.onTerminal,
      {
        fence,
        publishMapping: { cacheKey: current.cacheKey, artifactId, expiresAt },
      },
    )
    // A store that published the mapping in the same transaction has nothing left to do here.
    if (!this.store.atomicMappingPublish)
      await this.artifactCache.put(current.cacheKey, artifactId, expiresAt)

    return toPublicJob(updated)
  }

  private async getOwnedJob(
    jobId: string,
    requesterId: string,
  ): Promise<StoredPreviewJob> {
    if (!/^[a-z\d-]{8,64}$/i.test(jobId)) {
      throw new PreviewControlError("NOT_FOUND", "Preview job not found.", 404)
    }

    const job = await this.store.get(jobId)

    if (!job) {
      throw new PreviewControlError("NOT_FOUND", "Preview job not found.", 404)
    }

    if (job.requesterId !== requesterId) {
      throw new PreviewControlError("NOT_FOUND", "Preview job not found.", 404)
    }

    return job
  }

  private async refreshExpiry(
    job: StoredPreviewJob,
    fence?: LeaseFence,
  ): Promise<StoredPreviewJob> {
    if (new Date(job.expiresAt).getTime() > this.now().getTime()) {
      return job
    }

    if (job.status === "expired") {
      return job
    }

    return this.store.update(
      job.id,
      (current) => {
        if (current.status === "expired") {
          return current
        }

        if (ACTIVE_STATUSES.has(current.status)) {
          return {
            ...transition(current, "failed", this.now()),
            errorCode: "RUNNER_TIMEOUT",
            errorMessage: SAFE_ERROR_MESSAGES.RUNNER_TIMEOUT,
          }
        }

        if (TERMINAL_STATUSES.has(current.status)) {
          return {
            ...transition(current, "expired", this.now()),
            artifact: null,
          }
        }

        return current
      },
      this.onTerminal,
      { fence },
    )
  }
}

function validateCreateInput(
  request: CreatePreviewJobRequest,
  idempotencyKey: string,
): PreviewTarget {
  if (!/^[\x21-\x7e]{16,128}$/.test(idempotencyKey)) {
    throw new PreviewControlError(
      "INVALID_REQUEST",
      "Idempotency-Key must contain 16 to 128 visible ASCII characters.",
      400,
    )
  }

  try {
    validateRepositoryRef(request.repository)
  } catch (error) {
    throw asInvalidRequest(error)
  }

  if (
    request.contractVersion !== PREVIEW_CONTRACT_VERSION &&
    request.contractVersion !== LEGACY_PREVIEW_CONTRACT_VERSION
  ) {
    throw new PreviewControlError(
      "INVALID_REQUEST",
      "Unsupported preview contract version.",
      400,
    )
  }

  if (request.contractVersion === LEGACY_PREVIEW_CONTRACT_VERSION) {
    if (request.target !== undefined) {
      throw new PreviewControlError(
        "INVALID_REQUEST",
        "Legacy static-v1 requests must omit the preview target.",
        400,
      )
    }
    return { sourceRoot: "." }
  }

  if (!request.target || !isSafePreviewSourceRoot(request.target.sourceRoot)) {
    throw new PreviewControlError(
      "INVALID_REQUEST",
      "static-v2 requests require a safe explicit preview target.",
      400,
    )
  }

  return structuredClone(request.target)
}

function validateRequesterSubject(requesterSubject: string): void {
  if (!requesterSubject || requesterSubject.length > 128) {
    throw new PreviewControlError(
      "INVALID_REQUEST",
      "A valid preview requester is required.",
      400,
    )
  }
}

function validateRequester(requester: PreviewRequester): void {
  if (
    !requester.subject ||
    requester.subject.length > 128 ||
    !requester.ip ||
    requester.ip.length > 64
  ) {
    throw new PreviewControlError(
      "INVALID_REQUEST",
      "A valid preview requester is required.",
      400,
    )
  }
}

function validateResolvedPlan(
  value: BuildPlan,
  request: CreatePreviewJobRequest,
  target: PreviewTarget,
): BuildPlan {
  let plan: BuildPlan

  try {
    plan = validateBuildPlan(value)
  } catch (error) {
    if (error instanceof InvalidBuildPlanError) {
      throw new PreviewControlError(
        "UNSUPPORTED_REPOSITORY",
        "The server could not derive a safe static build plan.",
        422,
      )
    }

    throw error
  }

  if (
    plan.contractVersion !== request.contractVersion ||
    !sameRepository(plan.repository, request.repository) ||
    plan.sourceRoot !== target.sourceRoot
  ) {
    throw new PreviewControlError(
      "CONFLICT",
      "Resolved repository identity does not match the requested commit.",
      409,
    )
  }

  return plan
}

async function createRequestFingerprint(
  request: CreatePreviewJobRequest,
  target: PreviewTarget,
): Promise<string> {
  const canonical = JSON.stringify({
    repositoryId: request.repository.repositoryId,
    owner: request.repository.owner.toLowerCase(),
    name: request.repository.name.toLowerCase(),
    commitSha: request.repository.commitSha.toLowerCase(),
    contractVersion: request.contractVersion,
    sourceRoot: target.sourceRoot,
  })
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(canonical),
  )

  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("")
}

function assertSameIdempotentRequest(
  existingFingerprint: string,
  requestFingerprint: string,
): void {
  if (existingFingerprint !== requestFingerprint) {
    throw new PreviewControlError(
      "CONFLICT",
      "The idempotency key was already used for a different request.",
      409,
    )
  }
}

function assertActive(job: StoredPreviewJob): void {
  if (!ACTIVE_STATUSES.has(job.status)) {
    throw invalidTransition(job.status, "failed")
  }
}

function transition(
  job: StoredPreviewJob,
  status: PreviewJobStatus,
  now: Date,
): StoredPreviewJob {
  return {
    ...job,
    status,
    updatedAt: now.toISOString(),
  }
}

function invalidTransition(
  from: PreviewJobStatus,
  to: PreviewJobStatus,
): PreviewControlError {
  return new PreviewControlError(
    "INVALID_TRANSITION",
    `Preview job cannot transition from ${from} to ${to}.`,
    409,
  )
}

function sameRepository(
  left: PreviewRepositoryRef,
  right: PreviewRepositoryRef,
): boolean {
  return (
    left.repositoryId === right.repositoryId &&
    left.owner.toLowerCase() === right.owner.toLowerCase() &&
    left.name.toLowerCase() === right.name.toLowerCase() &&
    left.commitSha.toLowerCase() === right.commitSha.toLowerCase()
  )
}

function toPublicJob(job: StoredPreviewJob): PreviewJob {
  const publicJob: PreviewJob = {
    id: job.id,
    repository: job.repository,
    plan: job.plan,
    cacheKey: job.cacheKey,
    cacheStatus: job.cacheStatus,
    status: job.status,
    artifact: job.artifact,
    errorCode: job.errorCode,
    errorMessage: job.errorMessage,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    expiresAt: job.expiresAt,
  }
  return structuredClone(publicJob)
}

function earlierDate(left: Date, right: Date): Date {
  return left.getTime() <= right.getTime() ? left : right
}

function asInvalidRequest(error: unknown): PreviewControlError {
  return new PreviewControlError(
    "INVALID_REQUEST",
    error instanceof InvalidBuildPlanError
      ? error.message
      : "Preview job request is invalid.",
    400,
  )
}

/** Maps a resolver-boundary GitHub failure to this API's own typed control
 * error, logging only recognized `GitHubApiError` metadata. Returns `null`
 * for anything else so the caller re-throws the original error unchanged --
 * an unexpected programming exception must still produce the existing
 * generic safe 500 response, never a misleading 503. */
function toUpstreamControlError(
  error: unknown,
  logScope: string,
  now: () => Date,
): PreviewControlError | null {
  const outcome = classifyGitHubUpstreamError(error, now)
  if (!outcome) return null

  if (outcome.kind === "not-found") {
    return new PreviewControlError(
      "NOT_FOUND",
      "The requested repository or commit could not be found.",
      404,
    )
  }

  const githubError = error as {
    code: string
    status: number | null
    retryAt: Date | null
  }
  console.error(`[peephole] ${logScope} upstream GitHub failure`, {
    code: githubError.code,
    status: githubError.status,
    retryAt: githubError.retryAt ? githubError.retryAt.toISOString() : null,
  })

  return new PreviewControlError(
    "UPSTREAM_UNAVAILABLE",
    "The GitHub repository service is temporarily unavailable. Try again later.",
    503,
    outcome.retryAfterSeconds,
  )
}
