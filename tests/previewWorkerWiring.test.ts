import { describe, expect, it, vi } from "vitest"

import {
  FakeArtifactPublisher,
  FakeBuildExecutor,
  FakeDependencyInstaller,
  FakeOutputResolver,
  FakeSandboxProvisioner,
  FakeSourceArchiveFetcher,
} from "../services/preview-worker/fakeAdapters"
import type { SandboxProvisioner } from "../services/preview-worker/ports"
import {
  PreviewJobWorker,
  type PreviewJobRunOptions,
  type PreviewJobWorkerOptions,
} from "../services/preview-worker/worker"
import type { WorkerLogEvent } from "../services/preview-worker/workerLog"
import { PreviewControlPlane } from "../services/preview-api/controlPlane"
import {
  FixedWindowPreviewQuota,
  HmacPreviewArtifactSigner,
  InMemoryPreviewArtifactCache,
  InMemoryPreviewJobStore,
  InMemoryPreviewQueue,
} from "../services/preview-api/inMemoryAdapters"
import type { BuildPlan, PreviewRequester } from "../types/preview"
import type { ResolvedOutput } from "../types/runner"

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

const staticPlan: BuildPlan = {
  ...plan,
  packageManager: "none",
  installCommand: null,
  buildCommand: null,
  outputDirectory: ".",
}

const requester: PreviewRequester = {
  subject: "user-1",
  ip: "203.0.113.10",
}

const okOutput: ResolvedOutput = {
  entries: [{ path: "index.html", bytes: 100, isSymlink: false }],
}

const goodArchive = {
  compressedBytes: 10,
  entries: [{ path: "package.json", bytes: 10, isSymlink: false }],
}

interface RunSetup {
  resolvedPlan?: BuildPlan
  sandbox?: SandboxProvisioner
  fetcher?: FakeSourceArchiveFetcher
  workerOptions?: PreviewJobWorkerOptions
  runOptions?: PreviewJobRunOptions
  cacheReuse?: boolean
}

async function setup(input: RunSetup = {}) {
  const harness = createHarness(input.resolvedPlan)
  const created = await harness.control.create(
    { repository, contractVersion: "static-v1" },
    "request-0000000001",
    requester,
  )
  const queued = harness.queue.dequeue()
  if (!queued) throw new Error("expected a queued job")
  if (input.cacheReuse) {
    vi.spyOn(harness.control, "completeFromCache").mockResolvedValue(true)
  }
  const fetcher = input.fetcher ?? new FakeSourceArchiveFetcher()
  if (!input.fetcher) fetcher.setArchive(repository.commitSha, goodArchive)
  const sandbox = input.sandbox ?? new FakeSandboxProvisioner()
  const worker = new PreviewJobWorker(
    harness.control,
    fetcher,
    sandbox,
    new FakeDependencyInstaller(),
    new FakeBuildExecutor(),
    new FakeOutputResolver(okOutput),
    new FakeArtifactPublisher(),
    input.workerOptions,
  )
  return {
    harness,
    queued,
    worker,
    sandbox,
    get: () => harness.control.get(created.job.id, requester),
    run: () => worker.run(queued, input.runOptions),
  }
}

function collector() {
  const events: WorkerLogEvent[] = []
  return { events, log: (event: WorkerLogEvent) => void events.push(event) }
}

function steppingClock() {
  let t = 0
  return () => (t += 10)
}

function summary(events: WorkerLogEvent[]) {
  return events.map((e) =>
    [e.event, e.phase, e.result, e.outcome, e.errorCode]
      .filter((part) => part !== undefined)
      .join(":"),
  )
}

describe("PreviewJobWorker structured logging", () => {
  it("logs a successful run with install and build, with clock durations", async () => {
    const sink = collector()
    const s = await setup({
      workerOptions: { log: sink.log, monotonicNow: steppingClock() },
    })

    await s.run()

    expect(summary(sink.events)).toEqual([
      "job_started",
      "cache_recheck:miss",
      "sandbox_allocated",
      "phase_finished:fetch:ok",
      "phase_finished:install:ok",
      "phase_finished:build:ok",
      "phase_finished:publish:ok",
      "job_completed",
      "cleanup_finished:ok",
    ])
    expect(sink.events.map((e) => e.durationMs)).toEqual([
      undefined,
      undefined,
      10,
      10,
      10,
      10,
      10,
      110,
      10,
    ])
    expect(sink.events.every((e) => e.correlationId === "job-00000001")).toBe(
      true,
    )
    expect((await s.get()).status).toBe("ready")
  })

  it("logs only fetch and publish for a package-free plan", async () => {
    const sink = collector()
    const s = await setup({
      resolvedPlan: staticPlan,
      workerOptions: { log: sink.log },
    })

    await s.run()

    expect(summary(sink.events)).toEqual([
      "job_started",
      "cache_recheck:miss",
      "sandbox_allocated",
      "phase_finished:fetch:ok",
      "phase_finished:publish:ok",
      "job_completed",
      "cleanup_finished:ok",
    ])
  })

  it("logs cache reuse without sandbox or cleanup events", async () => {
    const sink = collector()
    const sandbox = new FakeSandboxProvisioner()
    const s = await setup({
      cacheReuse: true,
      sandbox,
      workerOptions: { log: sink.log },
    })

    await s.run()

    expect(summary(sink.events)).toEqual([
      "job_started",
      "cache_recheck:reused",
      "job_completed",
    ])
    expect(sandbox.allocatedIds).toHaveLength(0)
  })

  it("logs a failed fetch phase before job_failed", async () => {
    const sink = collector()
    const s = await setup({
      fetcher: new FakeSourceArchiveFetcher(),
      workerOptions: { log: sink.log },
    })

    await s.run()

    expect(summary(sink.events)).toEqual([
      "job_started",
      "cache_recheck:miss",
      "sandbox_allocated",
      "phase_finished:fetch:failed",
      "job_failed:FETCH_FAILED",
      "cleanup_finished:ok",
    ])
    expect(await s.get()).toMatchObject({
      status: "failed",
      errorCode: "FETCH_FAILED",
    })
  })

  it("logs a sandbox allocation failure without sandbox or cleanup events", async () => {
    const sink = collector()
    const s = await setup({
      sandbox: new FakeSandboxProvisioner(new Error("no capacity")),
      workerOptions: { log: sink.log },
    })

    await s.run()

    expect(summary(sink.events)).toEqual([
      "job_started",
      "cache_recheck:miss",
      "job_failed:RUNNER_UNAVAILABLE",
    ])
  })

  it("logs a failed cleanup and still propagates the error and runs the callback", async () => {
    const sink = collector()
    const cleanup = vi.fn()
    const sandbox: SandboxProvisioner = {
      allocate: async (jobId) => ({
        id: `workspace-${jobId}`,
        destroy: async () => {
          throw new Error("destroy boom")
        },
      }),
    }
    const s = await setup({
      sandbox,
      workerOptions: { log: sink.log, cleanup },
    })

    await expect(s.run()).rejects.toThrow("destroy boom")

    expect(cleanup).toHaveBeenCalledTimes(1)
    expect(summary(sink.events).slice(-2)).toEqual([
      "job_completed",
      "cleanup_finished:failed",
    ])
  })

  it("is not affected by a throwing or rejecting sink", async () => {
    const throwing = await setup({
      workerOptions: {
        log: () => {
          throw new Error("sink down")
        },
      },
    })
    await expect(throwing.run()).resolves.toBeUndefined()
    expect((await throwing.get()).status).toBe("ready")

    const rejecting = await setup({
      workerOptions: {
        log: async () => {
          throw new Error("sink rejected")
        },
      },
    })
    await expect(rejecting.run()).resolves.toBeUndefined()
    expect((await rejecting.get()).status).toBe("ready")
  })

  it("behaves as before when no log option is given", async () => {
    const sandbox = new FakeSandboxProvisioner()
    const s = await setup({ sandbox })

    await expect(s.run()).resolves.toBeUndefined()

    expect((await s.get()).status).toBe("ready")
    expect(sandbox.destroyedIds).toEqual(sandbox.allocatedIds)
    expect(sandbox.activeCount).toBe(0)
  })

  it("passes queueWaitMs through to job_started", async () => {
    const known = collector()
    const withWait = await setup({
      workerOptions: { log: known.log },
      runOptions: { queueWaitMs: 42 },
    })
    await withWait.run()
    expect(known.events[0]).toMatchObject({
      event: "job_started",
      queueWaitMs: 42,
      queueWaitKnown: true,
    })

    const unknown = collector()
    const without = await setup({ workerOptions: { log: unknown.log } })
    await without.run()
    expect(unknown.events[0]).toMatchObject({
      event: "job_started",
      queueWaitKnown: false,
    })
    expect(unknown.events[0]?.queueWaitMs).toBeUndefined()
  })

  it("never puts repository, plan, requester or error text in events", async () => {
    const sink = collector()
    const fetcher = new FakeSourceArchiveFetcher()
    fetcher.setArchive(repository.commitSha, new Error("secret-token-xyz"))
    const s = await setup({ fetcher, workerOptions: { log: sink.log } })

    await s.run()

    const allowed = new Set([
      "schema",
      "event",
      "correlationId",
      "queueWaitMs",
      "queueWaitKnown",
      "result",
      "phase",
      "outcome",
      "durationMs",
      "durationKnown",
      "errorCode",
    ])
    for (const event of sink.events) {
      for (const key of Object.keys(event)) expect(allowed.has(key)).toBe(true)
    }
    const text = JSON.stringify(sink.events)
    for (const forbidden of [
      "secret-token-xyz",
      "acme",
      "web",
      "0123456789abcdef",
      "user-1",
      "203.0.113.10",
      "npm ci",
      "npm run build",
      "dist",
    ]) {
      expect(text).not.toContain(forbidden)
    }
  })
})

function createHarness(resolvedPlan?: BuildPlan) {
  const queue = new InMemoryPreviewQueue()
  const control = new PreviewControlPlane(
    { resolve: async () => resolvedPlan ?? plan },
    new InMemoryPreviewJobStore(),
    queue,
    new InMemoryPreviewArtifactCache(),
    new HmacPreviewArtifactSigner(
      "peephole.run",
      "test-signing-secret-with-at-least-32-bytes",
    ),
    new FixedWindowPreviewQuota(),
    {
      runnerVersion: "runner-v1",
      now: () => new Date("2026-09-01T00:00:00.000Z"),
      createId: () => "job-00000001",
    },
  )

  return { control, queue }
}
