import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { PreviewControlPlane } from "../services/preview-api/controlPlane"
import {
  FixedWindowPreviewQuota,
  HmacPreviewArtifactSigner,
  InMemoryPreviewArtifactCache,
  InMemoryPreviewJobStore,
  InMemoryPreviewQueue,
} from "../services/preview-api/inMemoryAdapters"
import type { PreviewQueueConsumer } from "../services/preview-api/ports"
import {
  FakeArtifactPublisher,
  FakeBuildExecutor,
  FakeDependencyInstaller,
  FakeOutputResolver,
  FakeSandboxProvisioner,
  FakeSourceArchiveFetcher,
} from "../services/preview-worker/fakeAdapters"
import { PreviewJobWorker } from "../services/preview-worker/worker"
import { PreviewWorkerLoop } from "../services/preview-worker/workerLoop"
import { createProductionResourceAdmission } from "../services/production/resourceAdmissionRuntime"
import type { MemoryReadPort } from "../services/production/resourceMemoryProbe"
import type { BuildPlan } from "../types/preview"
import { vi } from "vitest"

class MemoryQueueConsumer implements PreviewQueueConsumer {
  attempts = 0
  acknowledgements = 0
  renewals = 0
  renewResult = true
  constructor(private readonly queue: InMemoryPreviewQueue) {}
  async lease() {
    const job = this.queue.dequeue()
    if (!job) return null
    this.attempts++
    return { job, attempts: 1 }
  }
  async acknowledge() {
    this.acknowledgements++
    return true
  }
  async release() {
    return true
  }
  async renew() {
    this.renewals++
    return this.renewResult
  }
}
class ControlledInstaller extends FakeDependencyInstaller {
  private openGate!: () => void
  private enteredOne!: () => void
  private enteredTwo!: () => void
  readonly one = new Promise<void>((resolve) => {
    this.enteredOne = resolve
  })
  readonly two = new Promise<void>((resolve) => {
    this.enteredTwo = resolve
  })
  private readonly hold = new Promise<void>((resolve) => {
    this.openGate = resolve
  })
  override async install(
    ...args: Parameters<FakeDependencyInstaller["install"]>
  ): Promise<void> {
    await super.install(...args)
    this.enteredOne()
    if (this.calls.length === 2) this.enteredTwo()
    await this.hold
  }
  open() {
    this.openGate()
  }
}

async function rig(enabled: boolean) {
  const queue = new InMemoryPreviewQueue()
  const consumer = new MemoryQueueConsumer(queue)
  let serial = 0
  const control = new PreviewControlPlane(
    {
      resolve: async (repository): Promise<BuildPlan> => ({
        contractVersion: "static-v1",
        repository,
        sourceRoot: ".",
        packageManager: "npm",
        installCommand: "npm ci",
        buildCommand: "npm run build",
        outputDirectory: "dist",
      }),
    },
    new InMemoryPreviewJobStore(),
    queue,
    new InMemoryPreviewArtifactCache(),
    new HmacPreviewArtifactSigner(
      "peephole.run",
      "test-signing-secret-with-at-least-32-bytes",
    ),
    new FixedWindowPreviewQuota({ perUser: 100, perUserRepository: 100 }),
    {
      runnerVersion: "synthetic",
      createId: () => `job-${String(++serial).padStart(8, "0")}`,
    },
  )
  const sandbox = new FakeSandboxProvisioner()
  const fetcher = new FakeSourceArchiveFetcher()
  const installer = new ControlledInstaller()
  let availableKb = 10000
  let memReads = 0
  let readWaiting!: () => void
  const waiting = new Promise<void>((resolve) => {
    readWaiting = resolve
  })
  const reader: MemoryReadPort = {
    read: async (file) => {
      if (file === "/proc/meminfo") {
        memReads++
        if (memReads > 1 && availableKb === 1) readWaiting()
        return `MemAvailable: ${String(availableKb)} kB\n`
      }
      if (file === "/proc/self/cgroup") return "0::/\n"
      if (file === "/proc/self/mountinfo")
        return "42 21 0:28 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n"
      if (file === "/sys/fs/cgroup/memory.current") return "0"
      if (file === "/sys/fs/cgroup/memory.max") return "max"
      throw new Error("unexpected synthetic read")
    },
  }
  const admission = await createProductionResourceAdmission({
    config: enabled
      ? {
          enabled: true,
          hostReserveBytes: 1024,
          futureGrowthBytes: 1024,
          waitBudgetMs: 8000,
          minimumExecutionMs: 1000,
        }
      : { enabled: false },
    disk: { readAdmissionHeadroom: async () => true },
    expectedOutsideBytes: async () => 10,
    hardLimitBytes: 20,
    makeReader: () => reader,
  })
  const failures: string[] = []
  const worker = new PreviewJobWorker(
    control,
    fetcher,
    sandbox,
    installer,
    new FakeBuildExecutor(),
    new FakeOutputResolver({
      entries: [{ path: "index.html", bytes: 1, isSymlink: false }],
    }),
    new FakeArtifactPublisher(),
    {
      admission,
      log: (event) => {
        if (event.event === "job_failed") failures.push(event.event)
      },
    },
  )
  let submitted = 0
  async function submit() {
    const index = ++submitted
    const repository = {
      repositoryId: index,
      owner: "test",
      name: "repo",
      commitSha: String(index).padStart(40, "0"),
    }
    fetcher.setArchive(repository.commitSha, {
      compressedBytes: 1,
      entries: [{ path: "package.json", bytes: 1, isSymlink: false }],
    })
    const requester = {
      subject: `test-${String(index)}`,
      ip: `203.0.113.${String(index)}`,
    }
    const job = await control.create(
      { repository, contractVersion: "static-v1" },
      `request-${String(index).padStart(12, "0")}`,
      requester,
    )
    return { job, requester }
  }
  const loop = (id: string) =>
    new PreviewWorkerLoop(consumer, worker, {
      workerId: id,
      leaseMs: 1000,
      pollIntervalMs: 10,
    })
  return {
    submit,
    loop,
    control,
    consumer,
    sandbox,
    installer,
    waiting,
    failures,
    memoryLow: () => {
      availableKb = 1
    },
    memoryHigh: () => {
      availableKb = 10000
    },
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date("2027-01-02T00:00:00Z"))
})
afterEach(() => vi.useRealTimers())
describe("actual static worker with synthetic admission inputs", () => {
  it.each([false, true])(
    "runs two distinct jobs concurrently when resources are ample (gate %s)",
    async (enabled) => {
      const h = await rig(enabled)
      const jobs = [await h.submit(), await h.submit()]
      const runs = [h.loop("worker-a").runOnce(), h.loop("worker-b").runOnce()]
      await h.installer.two
      expect(h.sandbox.activeCount).toBe(2)
      h.installer.open()
      await Promise.all(runs)
      for (const item of jobs)
        expect(
          (await h.control.get(item.job.job.id, item.requester)).status,
        ).toBe("ready")
      expect(h.consumer.attempts).toBe(2)
      expect(h.consumer.acknowledgements).toBe(2)
      expect(h.sandbox.activeCount).toBe(0)
    },
  )
  it("waits on an injected low-memory sample then runs with one attempt", async () => {
    const h = await rig(true)
    h.memoryLow()
    const item = await h.submit()
    const run = h.loop("worker-a").runOnce()
    await h.waiting
    expect(h.sandbox.activeCount).toBe(0)
    h.memoryHigh()
    await vi.advanceTimersByTimeAsync(1000)
    await h.installer.one
    h.installer.open()
    await run
    expect((await h.control.get(item.job.job.id, item.requester)).status).toBe(
      "ready",
    )
    expect(h.consumer.attempts).toBe(1)
    expect(h.consumer.acknowledgements).toBe(1)
    expect(h.sandbox.activeCount).toBe(0)
  })
  it("stops on failed lease renewal while waiting without allocating or acknowledging", async () => {
    const h = await rig(true)
    h.memoryLow()
    h.consumer.renewResult = false
    await h.submit()
    const run = h.loop("worker-a").runOnce()
    await h.waiting
    await vi.advanceTimersByTimeAsync(334)
    await run
    expect(h.consumer.renewals).toBe(1)
    expect(h.consumer.acknowledgements).toBe(0)
    expect(h.consumer.attempts).toBe(1)
    expect(h.sandbox.activeCount).toBe(0)
    expect(h.failures).toEqual([])
  })
})
