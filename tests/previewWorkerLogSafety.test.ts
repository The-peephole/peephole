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
import type { WorkerLogEvent } from "../services/preview-worker/workerLog"
import type { BuildPlan } from "../types/preview"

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
  packageManager: "none",
  installCommand: null,
  buildCommand: null,
  outputDirectory: ".",
}

interface Instrument {
  log?: (event: WorkerLogEvent) => unknown
  monotonicNow?: () => number
}

async function run(scenario: "success" | "fetch-failure", extra: Instrument) {
  const queue = new InMemoryPreviewQueue()
  const control = new PreviewControlPlane(
    { resolve: async () => plan },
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
  await control.create(
    { repository, contractVersion: "static-v1" },
    "request-0000000001",
    { subject: "user-1", ip: "203.0.113.10" },
  )
  const queued = queue.dequeue()
  if (!queued) throw new Error("expected a queued job")
  const fetcher = new FakeSourceArchiveFetcher()
  if (scenario === "success")
    fetcher.setArchive(repository.commitSha, {
      compressedBytes: 10,
      entries: [{ path: "index.html", bytes: 10, isSymlink: false }],
    })
  const sandbox = new FakeSandboxProvisioner()
  const fail = vi.spyOn(control, "failWorkerJob")
  const complete = vi.spyOn(control, "complete")
  const cleanup = vi.fn()
  const worker = new PreviewJobWorker(
    control,
    fetcher,
    sandbox,
    new FakeDependencyInstaller(),
    new FakeBuildExecutor(),
    new FakeOutputResolver({
      entries: [{ path: "index.html", bytes: 100, isSymlink: false }],
    }),
    new FakeArtifactPublisher(),
    { cleanup, ...extra } as never,
  )
  let error: string | null = null
  try {
    await worker.run(queued)
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught)
  }
  return {
    error,
    failWorkerJob: fail.mock.calls.map((call) => call.slice(1)),
    complete: complete.mock.calls.length,
    cleanup: cleanup.mock.calls.length,
    allocated: sandbox.allocatedIds.length,
    destroyed: sandbox.destroyedIds.length,
  }
}

const throwingFrom = (first: number, only = false) => {
  let calls = 0
  return {
    monotonicNow: () => {
      calls += 1
      if (only ? calls === first : calls >= first)
        throw new Error("clock exploded")
      return calls
    },
    reads: () => calls,
  }
}

describe.each(["success", "fetch-failure"] as const)(
  "instrumentation failure does not change the %s outcome",
  (scenario) => {
    it("baseline: sandboxes are always released", async () => {
      const base = await run(scenario, {})
      expect(base.allocated).toBe(base.destroyed)
    })

    it("a clock that throws from the nth read on, for every read the job makes", async () => {
      const base = await run(scenario, {})
      const probe = throwingFrom(Number.MAX_SAFE_INTEGER)
      await run(scenario, {
        log: () => undefined,
        monotonicNow: probe.monotonicNow,
      })
      expect(probe.reads()).toBeGreaterThan(3)
      for (let first = 1; first <= probe.reads() + 1; first += 1) {
        const clock = throwingFrom(first)
        const result = await run(scenario, {
          log: () => undefined,
          monotonicNow: clock.monotonicNow,
        })
        expect(result, "throws from read " + first).toEqual(base)
      }
    })

    it("a clock that throws at exactly one read", async () => {
      const base = await run(scenario, {})
      const probe = throwingFrom(Number.MAX_SAFE_INTEGER)
      await run(scenario, {
        log: () => undefined,
        monotonicNow: probe.monotonicNow,
      })
      for (let only = 1; only <= probe.reads(); only += 1) {
        const clock = throwingFrom(only, true)
        const result = await run(scenario, {
          log: () => undefined,
          monotonicNow: clock.monotonicNow,
        })
        expect(result, "throws at read " + only).toEqual(base)
      }
    })

    it("a clock that returns a non-finite value", async () => {
      const base = await run(scenario, {})
      expect(
        await run(scenario, {
          log: () => undefined,
          monotonicNow: () => Number.NaN,
        }),
      ).toEqual(base)
    })

    it("a sink that throws synchronously", async () => {
      const base = await run(scenario, {})
      const result = await run(scenario, {
        log: () => {
          throw new Error("sink exploded")
        },
      })
      expect(result).toEqual(base)
    })

    it("a sink that rejects asynchronously, without an unhandled rejection", async () => {
      const base = await run(scenario, {})
      const unhandled: unknown[] = []
      const record = (reason: unknown) => {
        unhandled.push(reason)
      }
      process.on("unhandledRejection", record)
      try {
        const result = await run(scenario, {
          log: () => Promise.reject(new Error("sink rejected")),
        })
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(result).toEqual(base)
        expect(unhandled).toEqual([])
      } finally {
        process.off("unhandledRejection", record)
      }
    })

    it("a healthy sink still receives events", async () => {
      const events: WorkerLogEvent[] = []
      await run(scenario, { log: (event) => void events.push(event) })
      expect(events.length).toBeGreaterThan(0)
    })
  },
)
