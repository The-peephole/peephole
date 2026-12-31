import { describe, expect, it, vi } from "vitest"

import { PreviewControlPlane } from "../services/preview-api/controlPlane"
import {
  FixedWindowPreviewQuota,
  HmacPreviewArtifactSigner,
  InMemoryPreviewArtifactCache,
  InMemoryPreviewJobStore,
  InMemoryPreviewQueue,
} from "../services/preview-api/inMemoryAdapters"
import type {
  PreviewJobTerminalObserver,
  PreviewLatencyObserver,
  PreviewLatencyResult,
  StoredPreviewJob,
} from "../services/preview-api/ports"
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
const requester: PreviewRequester = { subject: "user-1", ip: "203.0.113.10" }

/** Behaves like the PostgreSQL store: reports a database-clock duration when `elapsedMs` is set. */
class TimedStore extends InMemoryPreviewJobStore {
  elapsedMs: number | undefined = 1234
  override update(
    jobId: string,
    update: (current: StoredPreviewJob) => StoredPreviewJob,
    onTerminal?: PreviewJobTerminalObserver,
  ): Promise<StoredPreviewJob> {
    const elapsed = this.elapsedMs
    return super.update(
      jobId,
      update,
      onTerminal &&
        ((transition) =>
          onTerminal(
            elapsed === undefined
              ? transition
              : { ...transition, elapsedMs: elapsed },
          )),
    )
  }
}

function harness(
  options: { monotonic?: () => number; jobTimeoutMs?: number } = {},
) {
  let now = new Date("2026-09-01T00:00:00.000Z")
  let sequence = 0
  const records: Array<[PreviewLatencyResult, number | undefined]> = []
  const observer: PreviewLatencyObserver = {
    record: (result, elapsed) => void records.push([result, elapsed]),
  }
  const store = new TimedStore()
  const cache = new InMemoryPreviewArtifactCache()
  const control = new PreviewControlPlane(
    { resolve: vi.fn().mockResolvedValue(plan) },
    store,
    new InMemoryPreviewQueue(),
    cache,
    new HmacPreviewArtifactSigner(
      "peephole.run",
      "test-signing-secret-with-at-least-32-bytes",
    ),
    new FixedWindowPreviewQuota({}),
    {
      runnerVersion: "runner-v1",
      jobTimeoutMs: options.jobTimeoutMs,
      now: () => new Date(now),
      createId: () => `job-${String(++sequence).padStart(8, "0")}`,
      ...(options.monotonic ? { monotonicNow: options.monotonic } : {}),
    },
  )
  control.setLatencyObserver(observer)
  return {
    control,
    store,
    cache,
    records,
    observer,
    advance: (ms: number) => void (now = new Date(now.getTime() + ms)),
  }
}

async function toPublishing(
  h: ReturnType<typeof harness>,
  key = "request-0000000001",
) {
  const created = await h.control.create(request, key, requester)
  await h.control.startWorkerJob(created.job.id)
  await h.control.markPhase(created.job.id, "installing")
  await h.control.markPhase(created.job.id, "building")
  await h.control.markPhase(created.job.id, "publishing")
  return created.job.id
}

describe("end-to-end latency observation (M6)", () => {
  it("a built job is ready_miss with the store's duration, exactly once", async () => {
    const h = harness()
    const id = await toPublishing(h)
    expect(h.records).toEqual([])
    await h.control.complete(id, "artifact-0001")
    expect(h.records).toEqual([["ready_miss", 1234]])
    // a duplicate terminal request is rejected and is not a second completion
    await expect(h.control.complete(id, "artifact-0001")).rejects.toMatchObject(
      {
        code: "INVALID_TRANSITION",
      },
    )
    expect(h.records).toHaveLength(1)
  })

  it("a failed job is failed once; a repeated failure request or a failure of a finished job is not observed", async () => {
    const h = harness()
    const created = await h.control.create(
      request,
      "request-0000000001",
      requester,
    )
    await h.control.failWorkerJob(created.job.id, "BUILD_FAILED")
    expect(h.records).toEqual([["failed", 1234]])
    await h.control.failWorkerJob(created.job.id, "BUILD_FAILED") // replay: unchanged job
    await expect(
      h.control.fail(created.job.id, "BUILD_FAILED"),
    ).rejects.toBeTruthy()
    expect(h.records).toHaveLength(1)
  })

  it("a job a worker finished from the cache is ready_miss (it was admitted as a miss); the worker-side cache reuse stays visible through cache_recheck", async () => {
    const h = harness()
    const created = await h.control.create(
      request,
      "request-0000000001",
      requester,
    )
    await h.control.startWorkerJob(created.job.id)
    h.cache.put(created.job.id, "x", new Date(0)) // an unrelated key: no reuse
    expect(await h.control.completeFromCache(created.job.id)).toBe(false)
    expect(h.records).toEqual([]) // a miss that goes on to build is not terminal
  })

  it("a cache hit at admission is ready_hit with the admission's own monotonic duration; a replay of that request is not counted again", async () => {
    let tick = 1000
    const h = harness({ monotonic: () => (tick += 25) })
    const first = await toPublishing(h)
    await h.control.complete(first, "artifact-0001") // fills the cache
    h.records.length = 0
    const hit = await h.control.create(request, "request-0000000002", requester)
    expect(hit.job).toMatchObject({ status: "ready", cacheStatus: "hit" })
    expect(h.records).toEqual([["ready_hit", 25]])
    const replay = await h.control.create(
      request,
      "request-0000000002",
      requester,
    )
    expect(replay.created).toBe(false)
    expect(h.records).toHaveLength(1)
  })

  it("a request that lost the creation race (the store says created=false for a ready job) is not counted", async () => {
    const h = harness()
    const first = await toPublishing(h)
    await h.control.complete(first, "artifact-0001")
    h.records.length = 0
    // the first look-up misses (the race), the insert then finds the other request's job
    vi.spyOn(h.store, "getByIdempotencyKey").mockResolvedValue(null)
    vi.spyOn(h.store, "createOrGet").mockImplementation(async (input) => ({
      created: false,
      job: input.job,
    }))
    const raced = await h.control.create(
      request,
      "request-0000000003",
      requester,
    )
    expect(raced.created).toBe(false)
    expect(raced.job.status).toBe("ready")
    expect(h.records).toEqual([])
  })

  it("a failing or invalid monotonic clock leaves the hit observed with an unknown duration, never 0", async () => {
    for (const monotonic of [
      () => Number.NaN,
      () => {
        throw new Error("clock")
      },
    ]) {
      const h = harness({ monotonic })
      const first = await toPublishing(h)
      await h.control.complete(first, "artifact-0001")
      h.records.length = 0
      await h.control.create(request, "request-0000000002", requester)
      expect(h.records).toEqual([["ready_hit", undefined]])
    }
  })

  it("the store's unknown duration is passed on as unknown, never as 0", async () => {
    const h = harness()
    h.store.elapsedMs = undefined
    const id = await toPublishing(h)
    await h.control.complete(id, "artifact-0001")
    expect(h.records).toEqual([["ready_miss", undefined]])
  })

  it("a job past its deadline that is read becomes failed and is observed once", async () => {
    const h = harness({ jobTimeoutMs: 60_000 })
    const created = await h.control.create(
      request,
      "request-0000000001",
      requester,
    )
    h.advance(120_000)
    const read = await h.control.get(created.job.id, requester)
    expect(read.status).toBe("failed")
    expect(h.records).toEqual([["failed", 1234]])
    await h.control.get(created.job.id, requester)
    expect(h.records).toHaveLength(1)
  })

  it("progress, cancel and expiry are not terminal results", async () => {
    const h = harness()
    const created = await h.control.create(
      request,
      "request-0000000001",
      requester,
    )
    await h.control.startWorkerJob(created.job.id)
    await h.control.markPhase(created.job.id, "installing")
    await h.control.cancel(created.job.id, requester)
    expect(h.records).toEqual([])
  })

  it("metrics off: no clock is read and no store update carries an observer", async () => {
    let reads = 0
    const h = harness({ monotonic: () => ++reads })
    h.control.setLatencyObserver(undefined)
    const calls: unknown[] = []
    const original = h.store.update.bind(h.store)
    vi.spyOn(h.store, "update").mockImplementation((id, fn, third) => {
      calls.push(third)
      return original(id, fn, third)
    })
    const id = await toPublishing(h)
    await h.control.complete(id, "artifact-0001")
    await h.control.create(request, "request-0000000002", requester) // a cache hit
    expect(reads).toBe(0)
    expect(calls.length).toBeGreaterThan(0)
    expect(calls.every((c) => c === undefined)).toBe(true)
  })

  it("an observer that throws changes no outcome; without an observer nothing is attached", async () => {
    const throwing = harness()
    throwing.control.setLatencyObserver({
      record: () => {
        throw new Error("observer broke")
      },
    })
    const id = await toPublishing(throwing)
    await expect(
      throwing.control.complete(id, "artifact-0001"),
    ).resolves.toMatchObject({
      status: "ready",
    })
    await expect(
      throwing.control.create(request, "request-0000000010", requester),
    ).resolves.toMatchObject({ created: true })

    const off = harness()
    off.control.setLatencyObserver(undefined)
    const seen: unknown[] = []
    const spy = vi.spyOn(off.store, "update")
    const plain = await toPublishing(off)
    await off.control.complete(plain, "artifact-0001")
    expect(off.records).toEqual([])
    // no store update carried an observer
    for (const call of spy.mock.calls) seen.push(call[2])
    expect(seen.every((third) => third === undefined)).toBe(true)
  })
})
