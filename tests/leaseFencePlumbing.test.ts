import { describe, expect, it, vi } from "vitest"

import { PreviewControlPlane } from "../services/preview-api/controlPlane"
import { LeaseLostError } from "../services/preview-api/errors"
import {
  FixedWindowPreviewQuota,
  HmacPreviewArtifactSigner,
  InMemoryPreviewArtifactCache,
  InMemoryPreviewJobStore,
  InMemoryPreviewQueue,
} from "../services/preview-api/inMemoryAdapters"
import type {
  LeaseFence,
  PreviewJobTerminalObserver,
  PreviewJobUpdateOptions,
  StoredPreviewJob,
} from "../services/preview-api/ports"
import {
  FakeArtifactPublisher,
  FakeBuildExecutor,
  FakeDependencyInstaller,
  FakeOutputResolver,
  FakeSandboxProvisioner,
  FakeSourceArchiveFetcher,
} from "../services/preview-worker/fakeAdapters"
import { PreviewWorkerLoop } from "../services/preview-worker/workerLoop"
import { PreviewJobWorker } from "../services/preview-worker/worker"
import type { BuildPlan, CreatePreviewJobRequest } from "../types/preview"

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
const requester = { subject: "user-1", ip: "203.0.113.10" }
const output = {
  entries: [{ path: "index.html", bytes: 100, isSymlink: false }],
}
const FENCE: LeaseFence = { workerId: "worker-a", attempt: 2 }

/** Records the options of every update and can report a lost lease like the PostgreSQL store does. */
class RecordingStore extends InMemoryPreviewJobStore {
  readonly calls: Array<{ fence: LeaseFence | undefined; publish: boolean }> =
    []
  loseAfter: number | null = null
  atomicMappingPublish = false
  override async update(
    jobId: string,
    update: (current: StoredPreviewJob) => StoredPreviewJob,
    onTerminal?: PreviewJobTerminalObserver,
    options?: PreviewJobUpdateOptions,
  ): Promise<StoredPreviewJob> {
    if (options?.fence) {
      if (this.loseAfter !== null && this.calls.length >= this.loseAfter)
        throw new LeaseLostError()
    }
    this.calls.push({
      fence: options?.fence,
      publish: options?.publishMapping !== undefined,
    })
    return super.update(jobId, update, onTerminal, options)
  }
}

function harness(atomic = false, buildFailure: Error | null = null) {
  const store = new RecordingStore()
  store.atomicMappingPublish = atomic
  const queue = new InMemoryPreviewQueue()
  const cache = new InMemoryPreviewArtifactCache()
  const put = vi.spyOn(cache, "put")
  let sequence = 0
  const control = new PreviewControlPlane(
    { resolve: vi.fn().mockResolvedValue(plan) },
    store,
    queue,
    cache,
    new HmacPreviewArtifactSigner(
      "peephole.run",
      "test-signing-secret-with-at-least-32-bytes",
    ),
    new FixedWindowPreviewQuota({}),
    {
      runnerVersion: "runner-v1",
      createId: () => `job-${String(++sequence).padStart(8, "0")}`,
    },
  )
  const fetcher = new FakeSourceArchiveFetcher()
  fetcher.setArchive(repository.commitSha, {
    compressedBytes: 10,
    entries: [{ path: "package.json", bytes: 10, isSymlink: false }],
  })
  const sandbox = new FakeSandboxProvisioner()
  const failures: string[] = []
  const worker = new PreviewJobWorker(
    control,
    fetcher,
    sandbox,
    new FakeDependencyInstaller(),
    new FakeBuildExecutor(buildFailure),
    new FakeOutputResolver(output),
    new FakeArtifactPublisher(),
    {
      log: (event) =>
        void (event.event === "job_failed" && failures.push(event.event)),
    },
  )
  return { store, queue, cache, put, control, worker, sandbox, failures }
}

describe("the worker passes its lease to every state change", () => {
  it("start, phases and completion carry the fence; the completion also carries the mapping to publish", async () => {
    const h = harness()
    await h.control.create(request, "request-0000000001", requester)
    const job = h.queue.dequeue()
    if (!job) throw new Error("no job")
    await h.worker.run(job, { fence: FENCE })
    expect(h.store.calls.length).toBeGreaterThanOrEqual(5)
    expect(h.store.calls.every((c) => c.fence === FENCE)).toBe(true)
    expect(h.store.calls.filter((c) => c.publish)).toHaveLength(1)
    expect((await h.control.get("job-00000001", requester)).status).toBe(
      "ready",
    )
  })
  it("without a fence (no queue lease to check) nothing is fenced", async () => {
    const h = harness()
    await h.control.create(request, "request-0000000001", requester)
    const job = h.queue.dequeue()
    if (!job) throw new Error("no job")
    await h.worker.run(job)
    expect(h.store.calls.every((c) => c.fence === undefined)).toBe(true)
  })
  it("a store that publishes the mapping itself leaves the cache alone; one that does not gets the put after the transition", async () => {
    for (const atomic of [true, false]) {
      const h = harness(atomic)
      await h.control.create(request, "request-0000000001", requester)
      const job = h.queue.dequeue()
      if (!job) throw new Error("no job")
      await h.worker.run(job, { fence: FENCE })
      expect(h.put).toHaveBeenCalledTimes(atomic ? 0 : 1)
    }
  })
})

describe("a run that lost its lease writes nothing more and is not a failure", () => {
  it("lost before the run begins: nothing is started, allocated or logged as failed", async () => {
    const h = harness()
    h.store.loseAfter = 0
    await h.control.create(request, "request-0000000001", requester)
    const job = h.queue.dequeue()
    if (!job) throw new Error("no job")
    await expect(h.worker.run(job, { fence: FENCE })).resolves.toBe(
      "lease_lost",
    )
    expect(h.sandbox.allocatedIds).toEqual([])
    expect(h.failures).toEqual([])
    expect((await h.control.get("job-00000001", requester)).status).toBe(
      "queued",
    )
  })
  it("lost in the middle: the workspace is still destroyed, no failure is recorded, and no failure update is even attempted", async () => {
    const h = harness()
    await h.control.create(request, "request-0000000001", requester)
    const job = h.queue.dequeue()
    if (!job) throw new Error("no job")
    h.store.loseAfter = 2 // start and the first phase succeed, the next fenced change reports a lost lease
    await expect(h.worker.run(job, { fence: FENCE })).resolves.toBe(
      "lease_lost",
    )
    expect(h.sandbox.allocatedIds.length).toBe(1)
    expect(h.sandbox.destroyedIds).toEqual(h.sandbox.allocatedIds)
    expect(h.failures).toEqual([])
    expect((await h.control.get("job-00000001", requester)).status).not.toBe(
      "failed",
    )
    expect(h.store.calls).toHaveLength(2) // the attempted failure update was not even sent
  })
})

describe("the worker loop runs a job under the lease it actually holds", () => {
  it("passes its worker id and the attempt number of the lease", async () => {
    const seen: Array<LeaseFence | undefined> = []
    const queue = {
      lease: async () => ({
        job: { jobId: "job-1", repository, plan, cacheKey: "a".repeat(64) },
        attempts: 3,
      }),
      acknowledge: async () => true,
      release: async () => true,
      renew: async () => true,
    }
    const loop = new PreviewWorkerLoop(
      queue,
      { run: async (_job, options) => void seen.push(options?.fence) },
      { workerId: "worker-9", leaseMs: 30_000 },
    )
    expect(await loop.runOnce()).toBe(true)
    expect(seen).toEqual([{ workerId: "worker-9", attempt: 3 }])
  })
})

describe("a run that lost its lease is never acknowledged by the loop", () => {
  it("lease_lost: no acknowledge is sent; a normal result still acknowledges", async () => {
    for (const [result, acks] of [
      ["lease_lost", 0],
      [undefined, 1],
    ] as const) {
      let acknowledged = 0
      const queue = {
        lease: async () => ({
          job: { jobId: "job-1", repository, plan, cacheKey: "a".repeat(64) },
          attempts: 1,
        }),
        acknowledge: async () => {
          acknowledged += 1
          return true
        },
        release: async () => true,
        renew: async () => true,
      }
      const loop = new PreviewWorkerLoop(
        queue,
        { run: async () => result },
        { workerId: "worker-1", leaseMs: 30_000 },
      )
      expect(await loop.runOnce()).toBe(true)
      expect(acknowledged).toBe(acks)
    }
  })
})

describe("a failure the fence rejects is not counted as a failure", () => {
  it("build fails, then the failure update finds the lease lost: no job_failed, result lease_lost; with a valid lease it is counted", async () => {
    for (const lose of [true, false]) {
      const h = harness(false, new Error("build broke"))
      await h.control.create(request, "request-0000000001", requester)
      const job = h.queue.dequeue()
      if (!job) throw new Error("no job")
      // start + phases succeed; the failure update is the call that meets a lost lease
      if (lose) h.store.loseAfter = 3
      const result = await h.worker.run(job, { fence: FENCE })
      expect(result).toBe(lose ? "lease_lost" : undefined)
      expect(h.failures).toHaveLength(lose ? 0 : 1)
      expect(h.sandbox.destroyedIds).toEqual(h.sandbox.allocatedIds)
    }
  })
})
