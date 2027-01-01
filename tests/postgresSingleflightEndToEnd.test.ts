/**
 * The final integrated tree (lease arbitration + lease-attempt fencing + atomic publication) end to end on a real
 * PostgreSQL, in its own schema, with two worker loops. Orders are forced by a gate in the installer, not by sleeps.
 */
import { randomBytes } from "node:crypto"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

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
import { PreviewJobWorker } from "../services/preview-worker/worker"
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
  "Singleflight + fencing, two worker loops (real PostgreSQL, own schema)",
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

    function rig(singleflight: boolean) {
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
      )
      const loop = (id: string) =>
        new PreviewWorkerLoop(queue, worker, {
          workerId: id,
          leaseMs: 60_000,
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

    it("ON, two loops, four identical requests: while the leader builds the second loop finds nothing; then exactly one build and four ready jobs with their own artifacts", async () => {
      const r = rig(true)
      const commit = commitOf()
      const jobs = []
      for (let i = 0; i < 4; i += 1) jobs.push(await r.admit(commit))
      r.installer.hold(commit)
      const a = r.loop("worker-a")
      const b = r.loop("worker-b")
      const leader = a.runOnce()
      await r.installer.started.get(commit)
      expect(await b.runOnce()).toBe(false) // every other job has the leader's key: nothing to lease, no slot used
      expect(r.sandbox.allocatedIds).toHaveLength(1)
      r.installer.open(commit)
      expect(await leader).toBe(true)
      while (await b.runOnce()) {
        /* followers complete from the cache */
      }
      expect(r.builder.calls).toHaveLength(1)
      expect(r.installer.calls).toHaveLength(1)
      expect(r.sandbox.allocatedIds).toHaveLength(1)
      const urls = new Set<string>()
      for (const job of jobs) {
        const seen = await r.statusOf(job)
        expect(seen.status).toBe("ready")
        expect(seen.artifact?.url).toContain(job.id) // the artifact reference is signed for this job
        urls.add(seen.artifact?.url ?? "")
      }
      expect(urls.size).toBe(4)
      const leftovers = await pool.query(
        "SELECT count(*)::int AS n FROM peephole_preview_queue",
      )
      expect(leftovers.rows[0]).toEqual({ n: 0 }) // every row was acknowledged
    })

    it("OFF, the same situation: the second loop leases a sibling at once and the key is built twice", async () => {
      const r = rig(false)
      const commit = commitOf()
      await r.admit(commit)
      await r.admit(commit)
      r.installer.hold(commit)
      const a = r.loop("worker-a")
      const b = r.loop("worker-b")
      const first = a.runOnce()
      await r.installer.started.get(commit)
      const second = b.runOnce() // leases the sibling while the first is still installing
      await new Promise<void>((resolve) => {
        const poll = () =>
          r.installer.calls.length >= 2 ? resolve() : setTimeout(poll, 5)
        poll()
      })
      expect(r.installer.calls).toHaveLength(2)
      r.installer.open(commit)
      await Promise.all([first, second])
      expect(r.builder.calls).toHaveLength(2)
    })

    it("ON: different keys still build in parallel", async () => {
      const r = rig(true)
      const k1 = commitOf()
      const k2 = commitOf()
      await r.admit(k1)
      await r.admit(k2)
      r.installer.hold(k1)
      r.installer.hold(k2)
      const a = r.loop("worker-a")
      const b = r.loop("worker-b")
      const first = a.runOnce()
      const second = b.runOnce()
      await Promise.all([
        r.installer.started.get(k1),
        r.installer.started.get(k2),
      ]) // both inside install at the same time
      expect(r.sandbox.allocatedIds).toHaveLength(2)
      r.installer.open(k1)
      r.installer.open(k2)
      await Promise.all([first, second])
      expect(r.builder.calls).toHaveLength(2)
    })

    it("ON: the leader is cancelled while it builds; the next follower leads, builds and the others reuse", async () => {
      const r = rig(true)
      const commit = commitOf()
      const lead = await r.admit(commit)
      const f1 = await r.admit(commit)
      const f2 = await r.admit(commit)
      r.installer.hold(commit)
      const a = r.loop("worker-a")
      const running = a.runOnce()
      await r.installer.started.get(commit)
      await r.control.cancel(lead.id, { subject: lead.subject, ip: lead.ip })
      r.installer.open(commit)
      await running // the run ends: the job is cancelled, nothing is published
      expect((await r.statusOf(lead)).status).toBe("cancelled")
      expect(
        await r.cache.get(
          (
            await pool.query<{ cache_key: string }>(
              "SELECT cache_key FROM peephole_preview_jobs WHERE id = $1",
              [lead.id],
            )
          ).rows[0]?.cache_key ?? "",
          new Date(),
        ),
      ).toBeNull()
      const b = r.loop("worker-b")
      while (await b.runOnce()) {
        /* f1 leads and builds; f2 reuses */
      }
      expect((await r.statusOf(f1)).status).toBe("ready")
      expect((await r.statusOf(f2)).status).toBe("ready")
      expect(r.builder.calls.length).toBeLessThanOrEqual(2) // the cancelled leader's build may have ended; followers add exactly one
    })
  },
)
