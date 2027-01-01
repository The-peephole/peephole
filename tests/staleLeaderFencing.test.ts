import { describe, expect, it, vi } from "vitest"

import { PreviewControlPlane } from "../services/preview-api/controlPlane"
import {
  FixedWindowPreviewQuota,
  HmacPreviewArtifactSigner,
  InMemoryPreviewArtifactCache,
  InMemoryPreviewJobStore,
  InMemoryPreviewQueue,
} from "../services/preview-api/inMemoryAdapters"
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

function harness() {
  let sequence = 0
  const cache = new InMemoryPreviewArtifactCache()
  const control = new PreviewControlPlane(
    { resolve: vi.fn().mockResolvedValue(plan) },
    new InMemoryPreviewJobStore(),
    new InMemoryPreviewQueue(),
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
  return { control, cache }
}

async function toPublishing(
  control: PreviewControlPlane,
  key: string,
  subject: string,
) {
  const created = await control.create(request, key, {
    subject,
    ip: "203.0.113.10",
  })
  await control.startWorkerJob(created.job.id)
  await control.markPhase(created.job.id, "installing")
  await control.markPhase(created.job.id, "building")
  await control.markPhase(created.job.id, "publishing")
  return created.job
}

/**
 * What protects the job and the cache when a worker lost its lease but kept running (docs/SINGLEFLIGHT_DESIGN.md 5.4):
 * the recovery of the lease (a second start of the same job) fails the partial job, and from then on the stale
 * worker's completion is rejected inside the store's transaction, before anything is published.
 */
describe("a worker that lost its lease cannot publish", () => {
  it("after the recovery failed the partial job, the stale complete() is rejected and no cache entry appears", async () => {
    const { control, cache } = harness()
    const job = await toPublishing(control, "request-0000000001", "user-1")
    // another worker recovers the lease: the partial job is failed, not adopted
    expect(await control.startWorkerJob(job.id, true, false)).toBe(false)
    await expect(
      control.complete(job.id, "artifact-stale"),
    ).rejects.toMatchObject({ code: "INVALID_TRANSITION" })
    expect(await cache.get(job.cacheKey, new Date())).toBeNull()
    const seen = await control.get(job.id, {
      subject: "user-1",
      ip: "203.0.113.10",
    })
    expect(seen.status).toBe("failed")
    expect(seen.errorCode).toBe("RUNNER_UNAVAILABLE")
  })

  it("the recovering worker's own start of the failed job does nothing, so the follower is the only next builder", async () => {
    const { control } = harness()
    const job = await toPublishing(control, "request-0000000001", "user-1")
    await control.startWorkerJob(job.id, true, false)
    // a second recovery attempt (a third worker) changes nothing
    expect(await control.startWorkerJob(job.id, true, false)).toBe(false)
    expect(
      (await control.get(job.id, { subject: "user-1", ip: "203.0.113.10" }))
        .status,
    ).toBe("failed")
  })

  it("a stale leader that finishes BEFORE any recovery is a normal completion, and the later start of the same job is a no-op", async () => {
    const { control, cache } = harness()
    const job = await toPublishing(control, "request-0000000001", "user-1")
    await control.complete(job.id, "artifact-ok")
    expect(await cache.get(job.cacheKey, new Date())).toMatchObject({
      artifactId: "artifact-ok",
    })
    expect(await control.startWorkerJob(job.id, true, false)).toBe(false)
    expect(
      (await control.get(job.id, { subject: "user-1", ip: "203.0.113.10" }))
        .status,
    ).toBe("ready")
  })

  it("another requester's job for the same key is not affected by a stale leader's failed completion", async () => {
    const { control, cache } = harness()
    const stale = await toPublishing(control, "request-0000000001", "user-1")
    await control.startWorkerJob(stale.id, true, false)
    // the follower (same key, other requester) builds and publishes
    const follower = await control.create(request, "request-0000000002", {
      subject: "user-2",
      ip: "203.0.113.11",
    })
    expect(follower.job.cacheStatus).toBe("miss")
    await control.startWorkerJob(follower.job.id)
    await control.markPhase(follower.job.id, "installing")
    await control.markPhase(follower.job.id, "building")
    await control.markPhase(follower.job.id, "publishing")
    await control.complete(follower.job.id, "artifact-follower")
    await expect(
      control.complete(stale.id, "artifact-stale"),
    ).rejects.toMatchObject({ code: "INVALID_TRANSITION" })
    expect(await cache.get(stale.cacheKey, new Date())).toMatchObject({
      artifactId: "artifact-follower",
    })
  })
})
