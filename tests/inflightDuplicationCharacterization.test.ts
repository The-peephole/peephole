/**
 * P2D characterization: how the static preview pipeline treats several requests for the same public
 * repository, commit and build plan.
 *
 * Tests whose behaviour Stage 1 (worker-side cache recheck, PR #80) did NOT change keep recording it.
 * Three tests recorded "R requests -> R sandboxes/installs/builds/publishes" before Stage 1; they now assert
 * the Stage 1 behaviour and say so in their names. The full Stage 1 contract (cancel, expiry, failure, lease,
 * production host) is in tests/workerCacheRecheck*.test.ts. Parallel identical builds (W > 1) are still not
 * deduplicated.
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
import { PreviewJobWorker } from "../services/preview-worker/worker"
import { PreviewControlPlane } from "../services/preview-api/controlPlane"
import {
  FixedWindowPreviewQuota,
  HmacPreviewArtifactSigner,
  InMemoryPreviewArtifactCache,
  InMemoryPreviewJobStore,
  InMemoryPreviewQueue,
} from "../services/preview-api/inMemoryAdapters"
import type { PreviewPlanResolver } from "../services/preview-api/ports"
import type {
  BuildPlan,
  CreatePreviewJobRequest,
  PreviewRequester,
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

function harness() {
  let sequence = 0
  const queue = new InMemoryPreviewQueue()
  const cache = new InMemoryPreviewArtifactCache()
  const resolve = vi
    .fn<PreviewPlanResolver["resolve"]>()
    .mockResolvedValue(plan)
  const control = new PreviewControlPlane(
    { resolve },
    new InMemoryPreviewJobStore(),
    queue,
    cache,
    new HmacPreviewArtifactSigner(
      "peephole.run",
      "test-signing-secret-with-at-least-32-bytes",
    ),
    new FixedWindowPreviewQuota(),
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
  const installer = new FakeDependencyInstaller()
  const builder = new FakeBuildExecutor()
  const publisher = new FakeArtifactPublisher()
  const worker = new PreviewJobWorker(
    control,
    fetcher,
    sandbox,
    installer,
    builder,
    new FakeOutputResolver({
      entries: [{ path: "index.html", bytes: 100, isSymlink: false }],
    }),
    publisher,
  )
  async function drain(): Promise<number> {
    let runs = 0
    for (let job = queue.dequeue(); job; job = queue.dequeue()) {
      await worker.run(job)
      runs++
    }
    return runs
  }
  return {
    control,
    queue,
    cache,
    resolve,
    sandbox,
    installer,
    builder,
    publisher,
    drain,
  }
}

describe("duplicate work for the same public repository, commit and plan (current behaviour)", () => {
  it("state 1: the same idempotency key from the same requester is one job", async () => {
    const h = harness()
    const a = await h.control.create(request, "request-0000000001", user(1))
    const b = await h.control.create(request, "request-0000000001", user(1))
    expect(b.created).toBe(false)
    expect(b.job.id).toBe(a.job.id)
    expect(h.queue.size).toBe(1)
  })

  it("state 2: after the first build completed, a later request is a cache hit with no queue entry", async () => {
    const h = harness()
    await h.control.create(request, "request-0000000001", user(1))
    await h.drain()
    const later = await h.control.create(request, "request-0000000002", user(2))
    expect(later.job).toMatchObject({ cacheStatus: "hit", status: "ready" })
    expect(h.queue.size).toBe(0)
    expect(h.installer.calls).toHaveLength(1)
  })

  it("state 3/4: R requests before completion still create R jobs; since Stage 1 a single worker builds only once (was R builds)", async () => {
    const R = 4
    const h = harness()
    const jobs = []
    for (let n = 1; n <= R; n++) {
      jobs.push(
        await h.control.create(request, `request-00000000${n}0`, user(n)),
      )
    }
    // Different requesters, same plan: all are cache misses with distinct ids and cache keys equal.
    expect(new Set(jobs.map((j) => j.job.id)).size).toBe(R)
    expect(new Set(jobs.map((j) => j.job.cacheKey)).size).toBe(1)
    expect(jobs.every((j) => j.job.cacheStatus === "miss")).toBe(true)
    expect(h.queue.size).toBe(R)

    expect(await h.drain()).toBe(R)
    // Since Stage 1: the first job builds, the other R - 1 are completed from the cache before any
    // sandbox exists. Before Stage 1 each of these was R.
    expect(h.sandbox.allocatedIds).toHaveLength(1)
    expect(h.installer.calls).toHaveLength(1)
    expect(h.builder.calls).toHaveLength(1)
    expect(h.publisher.calls).toHaveLength(1)
  })

  it("the same requester with different idempotency keys is not deduplicated either", async () => {
    const h = harness()
    const a = await h.control.create(request, "request-aaaaaaaaaa", user(1))
    const b = await h.control.create(request, "request-bbbbbbbbbb", user(1))
    expect(b.created).toBe(true)
    expect(b.job.id).not.toBe(a.job.id)
    expect(h.queue.size).toBe(2)
  })

  it("since Stage 1 a job queued as a miss is completed from the cache when an identical build finished before it started (was: rebuilt)", async () => {
    const h = harness()
    await h.control.create(request, "request-0000000001", user(1))
    await h.control.create(request, "request-0000000002", user(2))
    const first = h.queue.dequeue()
    const second = h.queue.dequeue()
    if (!first || !second) throw new Error("expected two queued jobs")
    // Worker 1 finishes completely and fills the artifact cache...
    await new PreviewJobWorkerFor(h).run(first)
    expect(await h.cache.get(first.cacheKey, new Date())).not.toBeNull()
    // ...and the second job, admitted as a "miss", is finished from it without a rebuild.
    await new PreviewJobWorkerFor(h).run(second)
    expect(h.installer.calls).toHaveLength(1)
    expect(h.publisher.calls).toHaveLength(1)
    expect((await h.control.get(second.jobId, user(2))).status).toBe("ready")
  })

  it("the artifact cache holds the artifact of the single build (was: the last of R duplicate builds)", async () => {
    const h = harness()
    await h.control.create(request, "request-0000000001", user(1))
    await h.control.create(request, "request-0000000002", user(2))
    await h.drain()
    const cached = await h.cache.get(
      (await h.control.get("job-00000002", user(2))).cacheKey,
      new Date(),
    )
    expect(cached?.artifactId).toContain("job-00000001")
  })

  it("a different build setting for the same commit has a different cache key", async () => {
    const h = harness()
    const base = await h.control.create(request, "request-0000000001", user(1))
    h.resolve.mockResolvedValueOnce({
      ...plan,
      packageManager: "none",
      installCommand: null,
      buildCommand: null,
      outputDirectory: ".",
    })
    const other = await h.control.create(request, "request-0000000002", user(2))
    h.resolve.mockResolvedValueOnce({ ...plan, outputDirectory: "build" })
    const out = await h.control.create(request, "request-0000000003", user(3))
    expect(
      new Set([base.job.cacheKey, other.job.cacheKey, out.job.cacheKey]).size,
    ).toBe(3)
  })

  it("cancelling one duplicate does not affect another (they are independent jobs today)", async () => {
    const h = harness()
    const a = await h.control.create(request, "request-0000000001", user(1))
    const b = await h.control.create(request, "request-0000000002", user(2))
    await h.control.cancel(a.job.id, user(1))
    expect(await h.drain()).toBe(1)
    expect((await h.control.get(b.job.id, user(2))).status).toBe("ready")
    expect((await h.control.get(a.job.id, user(1))).status).toBe("cancelled")
  })
})

class PreviewJobWorkerFor {
  constructor(private readonly h: ReturnType<typeof harness>) {}
  async run(job: Parameters<PreviewJobWorker["run"]>[0]) {
    const worker = new PreviewJobWorker(
      this.h.control,
      (() => {
        const f = new FakeSourceArchiveFetcher()
        f.setArchive(repository.commitSha, {
          compressedBytes: 10,
          entries: [{ path: "package.json", bytes: 10, isSymlink: false }],
        })
        return f
      })(),
      this.h.sandbox,
      this.h.installer,
      this.h.builder,
      new FakeOutputResolver({
        entries: [{ path: "index.html", bytes: 100, isSymlink: false }],
      }),
      this.h.publisher,
    )
    await worker.run(job)
  }
}
