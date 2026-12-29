/**
 * P2D Stage 1 against the real ProductionArtifactHost (filesystem + store contract): a cache entry
 * whose artifact directory is gone must never be reused, and a present one is signed and extended.
 */
import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { ProductionArtifactHost } from "../services/production/artifactHost"
import type { ProductionArtifactStore } from "../services/preview-api/postgres/productionArtifactStore"
import { PreviewControlPlane } from "../services/preview-api/controlPlane"
import {
  FixedWindowPreviewQuota,
  InMemoryPreviewArtifactCache,
  InMemoryPreviewJobStore,
  InMemoryPreviewQueue,
} from "../services/preview-api/inMemoryAdapters"
import { PreviewJobWorker } from "../services/preview-worker/worker"
import {
  FakeBuildExecutor,
  FakeDependencyInstaller,
  FakeOutputResolver,
  FakeSandboxProvisioner,
  FakeSourceArchiveFetcher,
} from "../services/preview-worker/fakeAdapters"
import type { ArtifactPublisher } from "../services/preview-worker/ports"
import type { BuildPlan, PreviewRequester } from "../types/preview"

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
const user = (n: number): PreviewRequester => ({
  subject: `github:${n}`,
  ip: `203.0.113.${n}`,
})

class MemoryStore implements ProductionArtifactStore {
  readonly rows = new Map<string, Date>()
  async upsertMaxExpiry(id: string, expiresAt: Date) {
    const existing = this.rows.get(id)
    if (!existing || expiresAt > existing) this.rows.set(id, expiresAt)
  }
  async get(id: string) {
    const expiresAt = this.rows.get(id)
    return expiresAt ? { expiresAt } : null
  }
  async listExpired(now: Date) {
    return [...this.rows].filter(([, e]) => e <= now).map(([id]) => id)
  }
  async deleteIfStillExpired(id: string, now: Date) {
    const e = this.rows.get(id)
    if (!e || e > now) return false
    this.rows.delete(id)
    return true
  }
}

describe("worker cache recheck with the real ProductionArtifactHost", () => {
  let storageDir: string
  let store: MemoryStore
  let host: ProductionArtifactHost
  let published: string[]

  beforeEach(async () => {
    storageDir = await mkdtemp(path.join(os.tmpdir(), "peephole-recheck-"))
    store = new MemoryStore()
    host = new ProductionArtifactHost({ storageDir, store })
    published = []
  })
  afterEach(async () => {
    await rm(storageDir, { recursive: true, force: true })
  })

  const publisher: ArtifactPublisher = {
    async publish() {
      const artifactId = `artifact-${randomUUID()}`
      const dir = path.join(storageDir, artifactId)
      await mkdir(dir, { recursive: true })
      await writeFile(path.join(dir, "index.html"), "<!doctype html>")
      published.push(artifactId)
      return { artifactId }
    },
  }

  function setup() {
    let sequence = 0
    const queue = new InMemoryPreviewQueue()
    const cache = new InMemoryPreviewArtifactCache()
    const control = new PreviewControlPlane(
      { resolve: async () => plan },
      new InMemoryPreviewJobStore(),
      queue,
      cache,
      host,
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
    const installer = new FakeDependencyInstaller()
    const sandbox = new FakeSandboxProvisioner()
    const worker = new PreviewJobWorker(
      control,
      fetcher,
      sandbox,
      installer,
      new FakeBuildExecutor(),
      new FakeOutputResolver({
        entries: [{ path: "index.html", bytes: 100, isSymlink: false }],
      }),
      publisher,
    )
    return { control, queue, installer, sandbox, worker }
  }

  async function twoQueuedJobs(h: ReturnType<typeof setup>) {
    await h.control.create(
      { repository, contractVersion: "static-v1" },
      "request-0000000001",
      user(1),
    )
    const second = await h.control.create(
      { repository, contractVersion: "static-v1" },
      "request-0000000002",
      user(2),
    )
    const first = h.queue.dequeue()
    if (!first) throw new Error("expected a queued job")
    await h.worker.run(first)
    return second.job
  }

  it("reuses a present artifact: no second build, own signed URL, expiry recorded", async () => {
    const h = setup()
    const second = await twoQueuedJobs(h)
    const queued = h.queue.dequeue()
    if (!queued) throw new Error("expected the second job")
    await h.worker.run(queued)

    expect(h.installer.calls).toHaveLength(1)
    expect(published).toHaveLength(1)
    const job = await h.control.get(second.id, user(2))
    expect(job.status).toBe("ready")
    expect(job.artifact?.url).toContain(published[0])
    expect(store.rows.has(published[0] ?? "")).toBe(true)
  })

  it("never reuses a cache entry whose artifact directory was deleted: it rebuilds", async () => {
    const h = setup()
    const second = await twoQueuedJobs(h)
    await rm(path.join(storageDir, published[0] ?? ""), { recursive: true })

    const queued = h.queue.dequeue()
    if (!queued) throw new Error("expected the second job")
    await h.worker.run(queued)

    expect(h.installer.calls).toHaveLength(2)
    expect(published).toHaveLength(2)
    const job = await h.control.get(second.id, user(2))
    expect(job.status).toBe("ready")
    expect(job.artifact?.url).toContain(published[1])
    expect(job.artifact?.url).not.toContain(published[0])
    expect(h.sandbox.activeCount).toBe(0)
  })

  it("never reuses an artifact directory that lost its index.html", async () => {
    const h = setup()
    const second = await twoQueuedJobs(h)
    await rm(path.join(storageDir, published[0] ?? "", "index.html"))

    const queued = h.queue.dequeue()
    if (!queued) throw new Error("expected the second job")
    await h.worker.run(queued)

    expect(h.installer.calls).toHaveLength(2)
    expect((await h.control.get(second.id, user(2))).status).toBe("ready")
  })
})
