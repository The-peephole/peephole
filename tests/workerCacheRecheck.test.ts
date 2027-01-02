/**
 * P2D Stage 1: the static worker re-checks the build cache before it allocates a sandbox and
 * finishes the requester's OWN job from a valid cached artifact. In-memory adapters, fully
 * deterministic (gates instead of timing). Stage 2 (sharing an in-flight execution) is not
 * implemented, so identical builds that start in parallel (W > 1) still run in parallel.
 */
import { describe, expect, it, vi } from "vitest"

import {
  FakeArtifactPublisher,
  FakeBuildExecutor,
  FakeDependencyInstaller,
  FakeOutputResolver,
  FakeSandboxProvisioner,
  FakeSourceArchiveFetcher,
} from "../services/preview-worker/fakeAdapters"
import {
  PreviewJobWorker,
  type PreviewJobWorkerOptions,
} from "../services/preview-worker/worker"
import { ResourceAdmissionGate } from "../services/preview-worker/resourceAdmission"
import { InsufficientHostDiskSpaceError } from "../services/preview-worker/gvisor/sandboxDisk"
import { PreviewControlPlane } from "../services/preview-api/controlPlane"
import {
  FixedWindowPreviewQuota,
  HmacPreviewArtifactSigner,
  InMemoryPreviewArtifactCache,
  InMemoryPreviewJobStore,
  InMemoryPreviewQueue,
} from "../services/preview-api/inMemoryAdapters"
import type {
  PreviewArtifactCache,
  PreviewArtifactSigner,
  PreviewPlanResolver,
} from "../services/preview-api/ports"
import type {
  BuildPlan,
  CreatePreviewJobRequest,
  PreviewRequester,
  QueuedPreviewJob,
} from "../types/preview"

const repository = {
  repositoryId: 1,
  owner: "acme",
  name: "web",
  commitSha: "0123456789abcdef0123456789abcdef01234567",
}
const plan: BuildPlan = {
  contractVersion: "static-v1",
  repository,
  sourceRoot: ".",
  packageManager: "npm",
  installCommand: "npm ci",
  buildCommand: "npm run build",
  outputDirectory: "dist",
}
const request: CreatePreviewJobRequest = {
  repository,
  contractVersion: "static-v1",
}
const user = (n: number): PreviewRequester => ({
  subject: `github:${n}`,
  ip: `203.0.113.${n}`,
})
const output = {
  entries: [{ path: "index.html", bytes: 100, isSymlink: false }],
}

class GatedInstaller extends FakeDependencyInstaller {
  private release: (() => void) | null = null
  private readonly gate = new Promise<void>(
    (resolve) => (this.release = resolve),
  )
  private entered: (() => void) | null = null
  readonly started = new Promise<void>((resolve) => (this.entered = resolve))
  gated = false
  override async install(
    ...args: Parameters<FakeDependencyInstaller["install"]>
  ): Promise<void> {
    await super.install(...args)
    if (this.gated) {
      this.entered?.()
      await this.gate
    }
  }
  open() {
    this.release?.()
  }
}

interface Options {
  artifactTtlMs?: number
  jobTimeoutMs?: number
  builderFailure?: Error
  signer?: (inner: PreviewArtifactSigner) => PreviewArtifactSigner
  cache?: (inner: PreviewArtifactCache) => PreviewArtifactCache
  resolvedPlan?: () => BuildPlan
}

function harness(options: Options = {}) {
  let now = new Date("2026-09-01T00:00:00.000Z")
  let sequence = 0
  const queue = new InMemoryPreviewQueue()
  const innerCache = new InMemoryPreviewArtifactCache()
  const cache = options.cache ? options.cache(innerCache) : innerCache
  const hmac = new HmacPreviewArtifactSigner(
    "peephole.run",
    "test-signing-secret-with-at-least-32-bytes",
  )
  const signer = options.signer ? options.signer(hmac) : hmac
  const resolve = vi
    .fn<PreviewPlanResolver["resolve"]>()
    .mockImplementation(async () =>
      options.resolvedPlan ? options.resolvedPlan() : plan,
    )
  const control = new PreviewControlPlane(
    { resolve },
    new InMemoryPreviewJobStore(),
    queue,
    cache,
    signer,
    new FixedWindowPreviewQuota(),
    {
      runnerVersion: "runner-v1",
      artifactTtlMs: options.artifactTtlMs,
      jobTimeoutMs: options.jobTimeoutMs,
      now: () => new Date(now),
      createId: () => `job-${String(++sequence).padStart(8, "0")}`,
    },
  )
  const fetcher = new FakeSourceArchiveFetcher()
  fetcher.setArchive(repository.commitSha, {
    compressedBytes: 10,
    entries: [{ path: "package.json", bytes: 10, isSymlink: false }],
  })
  const sandbox = new FakeSandboxProvisioner()
  const installer = new GatedInstaller()
  const builder = new FakeBuildExecutor(options.builderFailure ?? null)
  const publisher = new FakeArtifactPublisher()
  const worker = (workerOptions: PreviewJobWorkerOptions = {}) =>
    new PreviewJobWorker(
      control,
      fetcher,
      sandbox,
      installer,
      builder,
      new FakeOutputResolver(output),
      publisher,
      workerOptions,
    )
  async function drain(): Promise<number> {
    let runs = 0
    for (let job = queue.dequeue(); job; job = queue.dequeue()) {
      await worker().run(job)
      runs++
    }
    return runs
  }
  return {
    control,
    queue,
    cache: innerCache,
    resolve,
    sandbox,
    installer,
    builder,
    publisher,
    worker,
    drain,
    advance(ms: number) {
      now = new Date(now.getTime() + ms)
    },
    now: () => new Date(now),
  }
}

function dequeue(h: ReturnType<typeof harness>): QueuedPreviewJob {
  const job = h.queue.dequeue()
  if (!job) throw new Error("expected a queued job")
  return job
}

function admissionPolicy() {
  const gate = new ResourceAdmissionGate(
    { disk: async () => true, memory: async () => true },
    {
      now: () => performance.now(),
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
    },
    { pollMs: 20, probeTimeoutMs: 1000 },
  )
  return {
    gate,
    now: () => performance.now(),
    waitBudgetMs: 10000,
    minimumExecutionMs: 0,
    retryDelayMs: 10,
    diskBytes: 1,
    memoryBytes: 1,
    isCleanDiskShortage: (error: unknown) =>
      error instanceof InsufficientHostDiskSpaceError,
  }
}

describe("worker-side build cache recheck (static previews)", () => {
  it("allocates with the proposed 20-second wait and 120-second execution reserve", async () => {
    const h = harness()
    const admission = {
      ...admissionPolicy(),
      waitBudgetMs: 20_000,
      minimumExecutionMs: 120_000,
    }
    const job = await h.control.create(request, "request-0000000020", user(20))
    await h.worker({ admission, totalJobTimeoutMs: 180_000 }).run(dequeue(h))
    expect(h.sandbox.allocatedIds).toHaveLength(1)
    expect(h.sandbox.destroyedIds).toEqual(h.sandbox.allocatedIds)
    expect((await h.control.get(job.job.id, user(20))).status).toBe("ready")
  })

  it.each(["budget", "closed"] as const)(
    "does not allocate if %s changes while rechecking the job",
    async (scenario) => {
      const h = harness()
      const admission = admissionPolicy()
      let elapsed = 0
      admission.now = () => performance.now() + elapsed
      admission.minimumExecutionMs = 1000
      let entered!: () => void
      let release!: () => void
      const waiting = new Promise<void>((resolve) => {
        entered = resolve
      })
      const resume = new Promise<void>((resolve) => {
        release = resolve
      })
      const check = h.control.isWorkerAttemptActive.bind(h.control)
      vi.spyOn(h.control, "isWorkerAttemptActive").mockImplementation(
        async (...args) => {
          entered()
          await resume
          return check(...args)
        },
      )
      await h.control.create(request, "request-0000000019", user(19))
      const running = h.worker({ admission }).run(dequeue(h))
      await waiting
      if (scenario === "budget") elapsed = 10_000
      else admission.gate.close()
      release()
      await running
      expect(h.sandbox.allocatedIds).toHaveLength(0)
      expect(h.publisher.calls).toHaveLength(0)
    },
  )
  it("does not fail, allocate, or publish when the lease is lost while waiting", async () => {
    const h = harness()
    let entered!: () => void
    const waiting = new Promise<void>((resolve) => {
      entered = resolve
    })
    const gate = new ResourceAdmissionGate(
      {
        disk: async () => {
          entered()
          return false
        },
        memory: async () => true,
      },
      {
        now: () => performance.now(),
        setTimeout: (fn, ms) => setTimeout(fn, ms),
        clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
      },
      { pollMs: 1000, probeTimeoutMs: 1000 },
    )
    const admission = { ...admissionPolicy(), gate }
    const failures: string[] = []
    await h.control.create(request, "request-0000000016", user(16))
    const lost = new AbortController()
    const running = h
      .worker({
        admission,
        log: (event) => {
          if (event.event === "job_failed") failures.push(event.event)
        },
      })
      .run(dequeue(h), { signal: lost.signal, leaseUncertain: lost.signal })
    await waiting
    lost.abort()
    expect(await running).toBe("lease_lost")
    expect(h.sandbox.allocatedIds).toHaveLength(0)
    expect(h.publisher.calls).toHaveLength(0)
    expect(failures).toEqual([])
  })
  it("destroys an allocation returned after cancellation and never publishes", async () => {
    const h = harness()
    const admission = admissionPolicy()
    let entered!: () => void
    let release!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    const resume = new Promise<void>((resolve) => {
      release = resolve
    })
    const allocate = h.sandbox.allocate.bind(h.sandbox)
    vi.spyOn(h.sandbox, "allocate").mockImplementation(async (id) => {
      entered()
      await resume
      return allocate(id)
    })
    await h.control.create(request, "request-0000000013", user(13))
    const controller = new AbortController()
    const running = h
      .worker({ admission })
      .run(dequeue(h), { signal: controller.signal })
    await started
    controller.abort()
    release()
    await running
    expect(h.sandbox.allocatedIds).toHaveLength(1)
    expect(h.sandbox.destroyedIds).toEqual(h.sandbox.allocatedIds)
    expect(h.publisher.calls).toHaveLength(0)
  })

  it("closes admission after uncertain allocation cleanup", async () => {
    const h = harness()
    const admission = admissionPolicy()
    vi.spyOn(h.sandbox, "allocate").mockRejectedValue(
      new AggregateError([new Error("cleanup")]),
    )
    await h.control.create(request, "request-0000000014", user(14))
    await h.worker({ admission }).run(dequeue(h))
    await expect(
      admission.gate.acquire({
        diskBytes: 1,
        memoryBytes: 1,
        deadline: performance.now() + 1000,
        minimumExecutionMs: 0,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ reason: "closed" })
  })

  it("keeps admission closed when workspace destruction fails", async () => {
    const h = harness()
    const admission = admissionPolicy()
    vi.spyOn(h.sandbox, "allocate").mockResolvedValue({
      id: "owned-workspace",
      destroy: async () => {
        throw new Error("cleanup failed")
      },
    })
    await h.control.create(request, "request-0000000017", user(17))
    await expect(h.worker({ admission }).run(dequeue(h))).rejects.toThrow(
      "cleanup failed",
    )
    await expect(
      admission.gate.acquire({
        diskBytes: 1,
        memoryBytes: 1,
        deadline: performance.now() + 1000,
        minimumExecutionMs: 0,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ reason: "closed" })
  })

  it("retries a clean typed disk shortage under the original attempt", async () => {
    vi.useFakeTimers()
    try {
      const h = harness()
      const admission = {
        ...admissionPolicy(),
        waitBudgetMs: 20_000,
        minimumExecutionMs: 120_000,
      }
      const allocate = h.sandbox.allocate.bind(h.sandbox)
      let refused!: () => void
      const firstRefusal = new Promise<void>((resolve) => {
        refused = resolve
      })
      let calls = 0
      vi.spyOn(h.sandbox, "allocate").mockImplementation(async (id) => {
        calls += 1
        if (calls === 1) {
          refused()
          throw new InsufficientHostDiskSpaceError(0, 1)
        }
        return allocate(id)
      })
      await h.control.create(request, "request-0000000015", user(15))
      const running = h.worker({ admission }).run(dequeue(h))
      await firstRefusal
      await vi.advanceTimersByTimeAsync(10)
      await running
      expect(calls).toBe(2)
      expect(h.sandbox.allocatedIds).toHaveLength(1)
      expect(h.sandbox.destroyedIds).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it("does not renew the admission wait deadline after clean allocation refusals", async () => {
    vi.useFakeTimers()
    try {
      const h = harness()
      const admission = {
        ...admissionPolicy(),
        waitBudgetMs: 20_000,
        minimumExecutionMs: 120_000,
        retryDelayMs: 5_000,
      }
      const allocate = vi
        .spyOn(h.sandbox, "allocate")
        .mockRejectedValue(new InsufficientHostDiskSpaceError(0, 1))
      const job = await h.control.create(
        request,
        "request-0000000021",
        user(21),
      )
      const running = h.worker({ admission }).run(dequeue(h))
      await vi.advanceTimersByTimeAsync(20_000)
      await running
      expect(allocate).toHaveBeenCalledTimes(4)
      expect((await h.control.get(job.job.id, user(21))).errorCode).toBe(
        "RUNNER_UNAVAILABLE",
      )
    } finally {
      vi.useRealTimers()
    }
  })

  it("counts admission waiting against the existing total job deadline", async () => {
    vi.useFakeTimers()
    try {
      const h = harness()
      const gate = new ResourceAdmissionGate(
        { disk: async () => false, memory: async () => true },
        {
          now: () => performance.now(),
          setTimeout: (fn, ms) => setTimeout(fn, ms),
          clearTimeout: (id) =>
            clearTimeout(id as ReturnType<typeof setTimeout>),
        },
        { pollMs: 20, probeTimeoutMs: 10 },
      )
      const job = await h.control.create(
        request,
        "request-0000000018",
        user(18),
      )
      const running = h
        .worker({
          admission: { ...admissionPolicy(), gate },
          totalJobTimeoutMs: 100,
        })
        .run(dequeue(h))
      await vi.advanceTimersByTimeAsync(100)
      await running
      expect((await h.control.get(job.job.id, user(18))).errorCode).toBe(
        "RUNNER_TIMEOUT",
      )
      expect(h.sandbox.allocatedIds).toHaveLength(0)
    } finally {
      vi.useRealTimers()
    }
  })
  it("rechecks a cache filled during admission wait without allocating another sandbox", async () => {
    const h = harness()
    let reached!: () => void
    const waiting = new Promise<void>((resolve) => {
      reached = resolve
    })
    const gate = new ResourceAdmissionGate(
      {
        disk: async (s) => {
          if (s.pendingDiskBytes > 0) reached()
          return s.pendingDiskBytes === 0
        },
        memory: async () => true,
      },
      {
        now: () => performance.now(),
        setTimeout: (fn, ms) => setTimeout(fn, ms),
        clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
      },
      { pollMs: 1000, probeTimeoutMs: 1000 },
    )
    const held = await gate.acquire({
      diskBytes: 1,
      memoryBytes: 1,
      deadline: performance.now() + 10000,
      minimumExecutionMs: 0,
      signal: new AbortController().signal,
    })
    const first = await h.control.create(
      request,
      "request-0000000011",
      user(11),
    )
    const second = await h.control.create(
      request,
      "request-0000000012",
      user(12),
    )
    const job1 = dequeue(h)
    const job2 = dequeue(h)
    const pending = h
      .worker({
        admission: {
          gate,
          now: () => performance.now(),
          waitBudgetMs: 10000,
          minimumExecutionMs: 0,
          retryDelayMs: 10,
          diskBytes: 1,
          memoryBytes: 1,
          isCleanDiskShortage: () => false,
        },
      })
      .run(job1)
    await waiting
    await h.worker().run(job2)
    held.release(true)
    await pending
    expect(h.sandbox.allocatedIds).toHaveLength(1)
    expect((await h.control.get(first.job.id, user(11))).status).toBe("ready")
    expect((await h.control.get(second.job.id, user(12))).status).toBe("ready")
  })
  it("W = 1: R identical requests from different requesters build once and every job becomes ready under its own id", async () => {
    const R = 6
    const h = harness()
    const created = []
    for (let n = 1; n <= R; n++) {
      created.push(
        await h.control.create(request, `request-000000000${n}`, user(n)),
      )
    }
    expect(h.queue.size).toBe(R)
    expect(await h.drain()).toBe(R)

    expect(h.sandbox.allocatedIds).toHaveLength(1)
    expect(h.installer.calls).toHaveLength(1)
    expect(h.builder.calls).toHaveLength(1)
    expect(h.publisher.calls).toHaveLength(1)
    expect(h.sandbox.activeCount).toBe(0)

    const refs = new Set<string>()
    for (const [index, entry] of created.entries()) {
      const job = await h.control.get(entry.job.id, user(index + 1))
      expect(job.status).toBe("ready")
      expect(job.id).toBe(entry.job.id)
      expect(job.artifact?.url).toContain(entry.job.id)
      refs.add(job.artifact?.url ?? "")
    }
    // Each requester got a reference signed for its own job id.
    expect(refs.size).toBe(R)
  })

  it("keeps per-requester access control: another requester still gets NOT_FOUND", async () => {
    const h = harness()
    const a = await h.control.create(request, "request-0000000001", user(1))
    const b = await h.control.create(request, "request-0000000002", user(2))
    await h.drain()
    await expect(h.control.get(b.job.id, user(1))).rejects.toMatchObject({
      code: "NOT_FOUND",
    })
    await expect(h.control.get(a.job.id, user(2))).rejects.toMatchObject({
      code: "NOT_FOUND",
    })
    await expect(h.control.cancel(b.job.id, user(1))).rejects.toMatchObject({
      code: "NOT_FOUND",
    })
  })

  it("cancellation stays independent: a cancelled duplicate is not completed from the cache", async () => {
    const h = harness()
    const a = await h.control.create(request, "request-0000000001", user(1))
    const b = await h.control.create(request, "request-0000000002", user(2))
    const c = await h.control.create(request, "request-0000000003", user(3))
    await h.control.cancel(b.job.id, user(2))
    await h.drain()
    expect((await h.control.get(a.job.id, user(1))).status).toBe("ready")
    expect((await h.control.get(b.job.id, user(2))).status).toBe("cancelled")
    expect((await h.control.get(c.job.id, user(3))).status).toBe("ready")
    expect(h.installer.calls).toHaveLength(1)
  })

  it("completeFromCache only acts on a job that is currently fetching", async () => {
    const h = harness()
    await h.control.create(request, "request-0000000001", user(1))
    const b = await h.control.create(request, "request-0000000002", user(2))
    await h.worker().run(dequeue(h)) // fills the cache; job 2 is still queued
    expect(await h.control.completeFromCache(b.job.id)).toBe(false) // queued, not started
    await h.worker().run(dequeue(h))
    expect((await h.control.get(b.job.id, user(2))).status).toBe("ready")
    expect(await h.control.completeFromCache(b.job.id)).toBe(false) // already ready
    expect(await h.control.completeFromCache("job-99999999")).toBe(false) // unknown
  })

  it("separates different cache keys", async () => {
    let variant = 0
    const h = harness({
      resolvedPlan: () =>
        variant++ % 2 === 0 ? plan : { ...plan, outputDirectory: "build" },
    })
    await h.control.create(request, "request-0000000001", user(1)) // dist
    await h.control.create(request, "request-0000000002", user(2)) // build
    await h.control.create(request, "request-0000000003", user(3)) // dist
    await h.control.create(request, "request-0000000004", user(4)) // build
    await h.drain()
    expect(h.installer.calls).toHaveLength(2)
    expect(new Set(h.installer.calls.map((p) => p.outputDirectory))).toEqual(
      new Set(["dist", "build"]),
    )
  })

  it("does not reuse an expired cache entry", async () => {
    const h = harness({ artifactTtlMs: 10 * 60_000, jobTimeoutMs: 60 * 60_000 })
    await h.control.create(request, "request-0000000001", user(1))
    const second = await h.control.create(
      request,
      "request-0000000002",
      user(2),
    )
    const first = dequeue(h)
    await h.worker().run(first)
    h.advance(20 * 60_000) // the cached artifact (10 min) is gone, the job (60 min) is not
    await h.worker().run(dequeue(h))
    expect(h.installer.calls).toHaveLength(2)
    expect((await h.control.get(second.job.id, user(2))).status).toBe("ready")
  })

  it("falls back to a real build when the cached artifact can no longer be signed (missing directory)", async () => {
    let missing = false
    const h = harness({
      signer: (inner) => ({
        sign: async (artifactId, jobId, expiresAt) => {
          if (missing && artifactId.includes("job-00000001"))
            throw new Error("artifact directory is missing")
          return inner.sign(artifactId, jobId, expiresAt)
        },
      }),
    })
    await h.control.create(request, "request-0000000001", user(1))
    const second = await h.control.create(
      request,
      "request-0000000002",
      user(2),
    )
    await h.worker().run(dequeue(h))
    missing = true // job 1's artifact is gone
    await h.worker().run(dequeue(h))
    expect(h.installer.calls).toHaveLength(2)
    expect(h.sandbox.allocatedIds).toHaveLength(2)
    const job = await h.control.get(second.job.id, user(2))
    expect(job.status).toBe("ready")
    expect(job.artifact?.url).toContain(second.job.id)
  })

  it("falls back to a real build when the cache lookup itself fails", async () => {
    let broken = false
    const h = harness({
      cache: (inner) => ({
        get: async (key, now) => {
          if (broken) throw new Error("cache unavailable")
          return inner.get(key, now)
        },
        put: (key, id, expires) => inner.put(key, id, expires),
      }),
    })
    await h.control.create(request, "request-0000000001", user(1))
    const second = await h.control.create(
      request,
      "request-0000000002",
      user(2),
    )
    await h.worker().run(dequeue(h))
    broken = true
    await h.worker().run(dequeue(h))
    expect(h.installer.calls).toHaveLength(2)
    expect((await h.control.get(second.job.id, user(2))).status).toBe("ready")
  })

  it("a cancelled job never reaches a sandbox or the cache path", async () => {
    const h = harness()
    await h.control.create(request, "request-0000000001", user(1))
    const b = await h.control.create(request, "request-0000000002", user(2))
    await h.worker().run(dequeue(h))
    const leased = dequeue(h) // already leased by a worker when the user cancels
    await h.control.cancel(b.job.id, user(2))
    await h.worker().run(leased)
    expect((await h.control.get(b.job.id, user(2))).status).toBe("cancelled")
    expect(h.sandbox.allocatedIds).toHaveLength(1)
  })

  it("an expired queued job is failed on its deadline, not completed from the cache, and costs no sandbox", async () => {
    const h = harness({ artifactTtlMs: 60 * 60_000, jobTimeoutMs: 10 * 60_000 })
    await h.control.create(request, "request-0000000001", user(1))
    const b = await h.control.create(request, "request-0000000002", user(2))
    await h.worker().run(dequeue(h)) // cache is valid for an hour
    h.advance(11 * 60_000) // job 2 passed its own 10 minute deadline while queued
    await h.worker().run(dequeue(h))
    const job = await h.control.get(b.job.id, user(2))
    // Failed on its deadline; reading it after the deadline reports the terminal job as expired.
    expect(["failed", "expired"]).toContain(job.status)
    expect(job.errorCode).toBe("RUNNER_TIMEOUT")
    expect(job.artifact).toBeNull()
    expect(h.sandbox.allocatedIds).toHaveLength(1)
    expect(h.installer.calls).toHaveLength(1)
  })

  it("an expired queued job with no cache entry costs no sandbox either", async () => {
    const h = harness({ jobTimeoutMs: 10 * 60_000 })
    const a = await h.control.create(request, "request-0000000001", user(1))
    h.advance(11 * 60_000)
    await h.worker().run(dequeue(h))
    const job = await h.control.get(a.job.id, user(1))
    expect(["failed", "expired"]).toContain(job.status)
    expect(job.errorCode).toBe("RUNNER_TIMEOUT")
    expect(h.sandbox.allocatedIds).toHaveLength(0)
  })

  it("a lease that was lost (aborted signal) completes nothing and allocates nothing", async () => {
    const h = harness()
    await h.control.create(request, "request-0000000001", user(1))
    const b = await h.control.create(request, "request-0000000002", user(2))
    await h.worker().run(dequeue(h))
    const controller = new AbortController()
    const second = dequeue(h)
    const lost = h.worker().run(second, { signal: controller.signal })
    controller.abort()
    await lost.catch(() => undefined)
    const job = await h.control.get(b.job.id, user(2))
    expect(job.status).not.toBe("ready")
    expect(h.sandbox.allocatedIds).toHaveLength(1)
  })

  it("a failed build registers nothing and the next job builds for itself", async () => {
    const h = harness({ builderFailure: new Error("build exploded") })
    const a = await h.control.create(request, "request-0000000001", user(1))
    const b = await h.control.create(request, "request-0000000002", user(2))
    await h.drain()
    expect((await h.control.get(a.job.id, user(1))).status).toBe("failed")
    expect((await h.control.get(b.job.id, user(2))).status).toBe("failed")
    expect(h.installer.calls).toHaveLength(2) // the failure was not shared or cached
    expect(
      await h.cache.get(
        (await h.control.get(a.job.id, user(1))).cacheKey,
        h.now(),
      ),
    ).toBeNull()
  })

  it("a build cancelled while running registers nothing in the cache", async () => {
    const h = harness()
    const a = await h.control.create(request, "request-0000000001", user(1))
    h.installer.gated = true
    const running = h.worker().run(dequeue(h))
    await h.installer.started
    await h.control.cancel(a.job.id, user(1))
    h.installer.open()
    await running
    expect((await h.control.get(a.job.id, user(1))).status).toBe("cancelled")
    expect(
      await h.cache.get(
        (await h.control.get(a.job.id, user(1))).cacheKey,
        h.now(),
      ),
    ).toBeNull()
  })

  it("an abandoned or recovered lease never completes from the cache", async () => {
    const h = harness()
    await h.control.create(request, "request-0000000001", user(1))
    const b = await h.control.create(request, "request-0000000002", user(2))
    await h.worker().run(dequeue(h)) // fills the cache
    await h.worker().run(dequeue(h), { abandon: true })
    const job = await h.control.get(b.job.id, user(2))
    expect(job.status).toBe("failed")
    expect(job.errorCode).toBe("RUNNER_UNAVAILABLE")
    expect(h.installer.calls).toHaveLength(1)
  })

  it("the cache-completed job does not rewrite the cache entry", async () => {
    const put = vi.fn()
    const h = harness({
      cache: (inner) => ({
        get: (key, now) => inner.get(key, now),
        put: async (key, id, expires) => {
          put(key, id)
          await inner.put(key, id, expires)
        },
      }),
    })
    await h.control.create(request, "request-0000000001", user(1))
    await h.control.create(request, "request-0000000002", user(2))
    await h.drain()
    expect(put).toHaveBeenCalledTimes(1)
  })

  it("a reused artifact never outlives the cache entry", async () => {
    const h = harness({ artifactTtlMs: 10 * 60_000, jobTimeoutMs: 60 * 60_000 })
    await h.control.create(request, "request-0000000001", user(1))
    const second = await h.control.create(
      request,
      "request-0000000002",
      user(2),
    )
    await h.worker().run(dequeue(h))
    const cached = await h.cache.get(
      (await h.control.get("job-00000001", user(1))).cacheKey,
      h.now(),
    )
    h.advance(4 * 60_000)
    await h.worker().run(dequeue(h))
    const job = await h.control.get(second.job.id, user(2))
    expect(new Date(job.expiresAt).getTime()).toBeLessThanOrEqual(
      cached?.expiresAt.getTime() ?? 0,
    )
  })

  it("the same idempotency key from different requesters creates separate jobs that still build once", async () => {
    const h = harness()
    const a = await h.control.create(request, "shared-key-0000000001", user(1))
    const b = await h.control.create(request, "shared-key-0000000001", user(2))
    expect(a.job.id).not.toBe(b.job.id)
    expect(a.created && b.created).toBe(true)
    await h.drain()
    expect(h.installer.calls).toHaveLength(1)
    expect((await h.control.get(b.job.id, user(2))).status).toBe("ready")
    // Replaying a key is still per requester and still idempotent.
    const replay = await h.control.create(
      request,
      "shared-key-0000000001",
      user(2),
    )
    expect(replay).toMatchObject({ created: false, job: { id: b.job.id } })
  })

  it("simultaneous completions leave one valid cache entry; a later request is a hit", async () => {
    const h = harness()
    await h.control.create(request, "request-0000000001", user(1))
    await h.control.create(request, "request-0000000002", user(2))
    h.installer.gated = true
    const first = h.worker().run(dequeue(h))
    const second = h.worker().run(dequeue(h))
    await h.installer.started
    h.installer.open()
    await Promise.all([first, second])
    const cacheKey = (await h.control.get("job-00000001", user(1))).cacheKey
    const cached = await h.cache.get(cacheKey, h.now())
    expect(cached).not.toBeNull()
    const later = await h.control.create(request, "request-0000000003", user(3))
    expect(later.job).toMatchObject({ cacheStatus: "hit", status: "ready" })
    expect(later.job.artifact?.url).toContain(later.job.id)
  })

  it("W > 1 limitation: identical builds that start in parallel are still both built", async () => {
    const h = harness()
    await h.control.create(request, "request-0000000001", user(1))
    await h.control.create(request, "request-0000000002", user(2))
    h.installer.gated = true
    const first = h.worker().run(dequeue(h))
    const second = h.worker().run(dequeue(h))
    await h.installer.started
    // Both passed the cache recheck (nothing cached yet) and both hold a sandbox.
    expect(h.sandbox.activeCount).toBe(2)
    h.installer.open()
    await Promise.all([first, second])
    expect(h.installer.calls).toHaveLength(2)
    expect(h.publisher.calls).toHaveLength(2)
  })
})
