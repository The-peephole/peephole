/**
 * The final integrated tree (lease arbitration + lease-attempt fencing + atomic publication) end to end on a real
 * PostgreSQL, in its own schema, with two worker loops. Orders are forced by a gate in the installer, not by sleeps.
 */
import { randomBytes } from "node:crypto"
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"

import { PreviewControlPlane } from "../services/preview-api/controlPlane"
import {
  FixedWindowPreviewQuota,
  HmacPreviewArtifactSigner,
} from "../services/preview-api/inMemoryAdapters"
import { PostgresPreviewArtifactCache } from "../services/preview-api/postgres/artifactCache"
import { readPostgresConfig } from "../services/preview-api/postgres/config"
import { PgPoolDatabase } from "../services/preview-api/postgres/database"
import { PostgresPreviewJobStore } from "../services/preview-api/postgres/jobStore"
import { applyPostgresMigrations } from "../services/preview-api/postgres/migrate"
import { PostgresPreviewQueue } from "../services/preview-api/postgres/queue"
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
import { PreviewWorkerLoop } from "../services/preview-worker/workerLoop"
import type { BuildPlan, PreviewRepositoryRef } from "../types/preview"

const connectionString = process.env.PEEPHOLE_POSTGRES_TEST_URL
const describeWithPostgres = connectionString ? describe : describe.skip
const SCHEMA = `sf_e2e_${randomBytes(6).toString("hex")}`
const output = {
  entries: [{ path: "index.html", bytes: 100, isSymlink: false }],
}

class GatedInstaller extends FakeDependencyInstaller {
  private readonly gates = new Map<
    string,
    { release: () => void; promise: Promise<void> }
  >()
  private readonly entered = new Map<string, () => void>()
  readonly started = new Map<string, Promise<void>>()
  hold(commit: string): void {
    let release!: () => void
    const promise = new Promise<void>((resolve) => (release = resolve))
    this.gates.set(commit, { release, promise })
    this.started.set(
      commit,
      new Promise<void>((resolve) => this.entered.set(commit, resolve)),
    )
  }
  open(commit: string): void {
    this.gates.get(commit)?.release()
  }
  override async install(
    ...args: Parameters<FakeDependencyInstaller["install"]>
  ): Promise<void> {
    await super.install(...args)
    const commit = args[2].repository.commitSha
    this.entered.get(commit)?.()
    await this.gates.get(commit)?.promise
  }
}

describeWithPostgres(
  "Resource admission, two worker loops (real PostgreSQL, own schema)",
  () => {
    let admin: PgPoolDatabase
    let pool: PgPoolDatabase

    beforeAll(async () => {
      admin = new PgPoolDatabase(
        readPostgresConfig({
          PEEPHOLE_DATABASE_URL: connectionString,
          PEEPHOLE_DATABASE_POOL_SIZE: "2",
        }).pool,
      )
      await admin.query(`CREATE SCHEMA ${SCHEMA}`)
      const url = new URL(connectionString as string)
      url.searchParams.set("options", `-c search_path=${SCHEMA}`)
      pool = new PgPoolDatabase(
        readPostgresConfig({
          PEEPHOLE_DATABASE_URL: url.toString(),
          PEEPHOLE_DATABASE_POOL_SIZE: "10",
        }).pool,
      )
      await applyPostgresMigrations(pool)
    })
    afterAll(async () => {
      await pool?.close()
      if (admin) {
        await admin
          .query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`)
          .catch(() => undefined)
        await admin.close()
      }
    })
    beforeEach(async () => {
      await pool.query("DELETE FROM peephole_preview_jobs")
      await pool.query("DELETE FROM peephole_preview_artifacts")
    })

    function rig(singleflight: boolean, options: PreviewJobWorkerOptions) {
      const queue = new PostgresPreviewQueue(pool, { singleflight })
      const cache = new PostgresPreviewArtifactCache(pool)
      const control = new PreviewControlPlane(
        {
          resolve: async (
            repository: PreviewRepositoryRef,
          ): Promise<BuildPlan> => ({
            contractVersion: "static-v1",
            repository,
            sourceRoot: ".",
            packageManager: "npm",
            installCommand: "npm ci",
            buildCommand: "npm run build",
            outputDirectory: "dist",
          }),
        },
        new PostgresPreviewJobStore(pool, { publishMappingAtomically: true }),
        queue,
        cache,
        new HmacPreviewArtifactSigner(
          "peephole.run",
          "test-signing-secret-with-at-least-32-bytes",
        ),
        new FixedWindowPreviewQuota({
          perUser: 10_000,
          perUserRepository: 10_000,
        }),
        { runnerVersion: "runner-e2e", createId: () => crypto.randomUUID() },
      )
      const fetcher = new FakeSourceArchiveFetcher()
      const sandbox = new FakeSandboxProvisioner()
      const installer = new GatedInstaller()
      const builder = new FakeBuildExecutor(null)
      const worker = new PreviewJobWorker(
        control,
        fetcher,
        sandbox,
        installer,
        builder,
        new FakeOutputResolver(output),
        new FakeArtifactPublisher(),
        options,
      )
      const loop = (id: string, leaseMs = 60_000) =>
        new PreviewWorkerLoop(queue, worker, {
          workerId: id,
          leaseMs,
          pollIntervalMs: 10,
        })
      let n = 0
      const admit = async (commit: string) => {
        fetcher.setArchive(commit, {
          compressedBytes: 10,
          entries: [{ path: "package.json", bytes: 10, isSymlink: false }],
        })
        const repository: PreviewRepositoryRef = {
          repositoryId: 9,
          owner: "acme",
          name: "web",
          commitSha: commit,
        }
        const created = await control.create(
          { repository, contractVersion: "static-v1" },
          `request-${String(++n).padStart(12, "0")}`,
          { subject: `user-${String(n)}`, ip: `203.0.113.${String(10 + n)}` },
        )
        return {
          id: created.job.id,
          subject: `user-${String(n)}`,
          ip: `203.0.113.${String(10 + n)}`,
        }
      }
      const statusOf = async (j: { id: string; subject: string; ip: string }) =>
        control.get(j.id, { subject: j.subject, ip: j.ip })
      return {
        queue,
        control,
        sandbox,
        installer,
        builder,
        loop,
        admit,
        statusOf,
        cache,
      }
    }
    const commitOf = () => randomBytes(20).toString("hex")

    for (const singleflight of [false, true]) {
      it(`keeps one attempt while waiting, then runs distinct jobs (Singleflight ${String(singleflight)})`, async () => {
        let entered!: () => void
        const waiting = new Promise<void>((resolve) => {
          entered = resolve
        })
        const gate = new ResourceAdmissionGate(
          {
            disk: async (s) => {
              if (s.pendingDiskBytes > 0) entered()
              return s.pendingDiskBytes === 0
            },
            memory: async () => true,
          },
          {
            now: () => performance.now(),
            setTimeout: (fn, ms) => setTimeout(fn, ms),
            clearTimeout: (id) =>
              clearTimeout(id as ReturnType<typeof setTimeout>),
          },
          { pollMs: 1000, probeTimeoutMs: 1000 },
        )
        const held = await gate.acquire({
          diskBytes: 1,
          memoryBytes: 1,
          deadline: performance.now() + 30000,
          minimumExecutionMs: 0,
          signal: new AbortController().signal,
        })
        const r = rig(singleflight, {
          admission: {
            gate,
            now: () => performance.now(),
            waitBudgetMs: 20000,
            minimumExecutionMs: 0,
            retryDelayMs: 10,
            diskBytes: 1,
            memoryBytes: 1,
            isCleanDiskShortage: () => false,
          },
        })
        let renewed!: () => void
        const renewalObserved = new Promise<void>((resolve) => {
          renewed = resolve
        })
        const renew = r.queue.renew.bind(r.queue)
        vi.spyOn(r.queue, "renew").mockImplementation(async (...args) => {
          const result = await renew(...args)
          if (result) renewed()
          return result
        })
        const a = await r.admit(commitOf())
        const b = await r.admit(commitOf())
        const first = r.loop("worker-a", 1000).runOnce()
        const second = r.loop("worker-b", 1000).runOnce()
        await waiting
        await renewalObserved
        const rows = await pool.query<{ attempts: number }>(
          "SELECT attempts FROM peephole_preview_queue WHERE status = 'leased' ORDER BY attempts",
        )
        expect(rows.rows.length).toBeGreaterThanOrEqual(1)
        expect(rows.rows.every((row) => row.attempts === 1)).toBe(true)
        expect(r.sandbox.allocatedIds).toHaveLength(0)
        held.release(true)
        await Promise.all([first, second])
        expect((await r.statusOf(a)).status).toBe("ready")
        expect((await r.statusOf(b)).status).toBe("ready")
        expect(r.sandbox.allocatedIds).toHaveLength(2)
      })
    }

    it("leaves an expired lease untouched when renewal fails during admission", async () => {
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
          clearTimeout: (id) =>
            clearTimeout(id as ReturnType<typeof setTimeout>),
        },
        { pollMs: 1000, probeTimeoutMs: 1000 },
      )
      const failures: string[] = []
      const r = rig(true, {
        log: (event) => {
          if (event.event === "job_failed") failures.push(event.event)
        },
        admission: {
          gate,
          now: () => performance.now(),
          waitBudgetMs: 20000,
          minimumExecutionMs: 0,
          retryDelayMs: 10,
          diskBytes: 1,
          memoryBytes: 1,
          isCleanDiskShortage: () => false,
        },
      })
      const job = await r.admit(commitOf())
      const running = r.loop("worker-a", 1000).runOnce()
      await waiting
      await pool.query(
        "UPDATE peephole_preview_queue SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE job_id = $1",
        [job.id],
      )
      await running
      expect(await r.queue.acknowledge(job.id, "worker-a", 1)).toBe(false)
      expect(await r.queue.release(job.id, "worker-a", new Date(), 1)).toBe(
        false,
      )
      await pool.query(
        "UPDATE peephole_preview_jobs SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1",
        [job.id],
      )
      await expect(
        r.control.isWorkerJobActive(job.id, {
          workerId: "worker-a",
          attempt: 1,
        }),
      ).rejects.toMatchObject({ name: "LeaseLostError" })
      const jobs = await pool.query<{ status: string }>(
        "SELECT status FROM peephole_preview_jobs WHERE id = $1",
        [job.id],
      )
      expect(jobs.rows).toEqual([{ status: "fetching" }])
      const rows = await pool.query<{ status: string; attempts: number }>(
        "SELECT status, attempts FROM peephole_preview_queue WHERE job_id = $1",
        [job.id],
      )
      expect(rows.rows).toEqual([{ status: "leased", attempts: 1 }])
      expect(r.sandbox.allocatedIds).toHaveLength(0)
      expect(failures).toEqual([])
    })

    it("fences an expired attempt before allocating even before renewal detects it", async () => {
      let entered!: () => void
      const waiting = new Promise<void>((resolve) => {
        entered = resolve
      })
      const gate = new ResourceAdmissionGate(
        {
          disk: async (s) => {
            if (s.pendingDiskBytes > 0) entered()
            return s.pendingDiskBytes === 0
          },
          memory: async () => true,
        },
        {
          now: () => performance.now(),
          setTimeout: (fn, ms) => setTimeout(fn, ms),
          clearTimeout: (id) =>
            clearTimeout(id as ReturnType<typeof setTimeout>),
        },
        { pollMs: 1000, probeTimeoutMs: 1000 },
      )
      const held = await gate.acquire({
        diskBytes: 1,
        memoryBytes: 1,
        deadline: performance.now() + 30000,
        minimumExecutionMs: 0,
        signal: new AbortController().signal,
      })
      const r = rig(true, {
        admission: {
          gate,
          now: () => performance.now(),
          waitBudgetMs: 20000,
          minimumExecutionMs: 0,
          retryDelayMs: 10,
          diskBytes: 1,
          memoryBytes: 1,
          isCleanDiskShortage: () => false,
        },
      })
      const job = await r.admit(commitOf())
      const running = r.loop("worker-a").runOnce()
      await waiting
      await pool.query(
        "UPDATE peephole_preview_queue SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE job_id = $1",
        [job.id],
      )
      held.release(true)
      await running
      expect(r.sandbox.allocatedIds).toHaveLength(0)
      const rows = await pool.query<{ status: string; attempts: number }>(
        "SELECT status, attempts FROM peephole_preview_queue WHERE job_id = $1",
        [job.id],
      )
      expect(rows.rows).toEqual([{ status: "leased", attempts: 1 }])
    })
  },
)
