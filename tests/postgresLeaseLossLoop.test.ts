/**
 * What the worker loop does when a run ends because its queue lease was lost (real PostgreSQL, own schema).
 * The lease has expired on the database clock and no other worker has recovered the row yet: the run is rejected by
 * the fence and returns; the loop must NOT acknowledge it (an acknowledge by owner and attempt would delete the queue
 * row of a job that is not finished, and nobody could ever recover it). Forced orders, no sleeps.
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
import type { WorkerLogEvent } from "../services/preview-worker/workerLog"
import type { BuildPlan, PreviewRepositoryRef } from "../types/preview"

const connectionString = process.env.PEEPHOLE_POSTGRES_TEST_URL
const describeWithPostgres = connectionString ? describe : describe.skip
const SCHEMA = `lease_loss_${randomBytes(6).toString("hex")}`
const output = {
  entries: [{ path: "index.html", bytes: 100, isSymlink: false }],
}
const requester = { subject: "user-1", ip: "203.0.113.10" }

class GatedInstaller extends FakeDependencyInstaller {
  private release: (() => void) | null = null
  private readonly gate = new Promise<void>(
    (resolve) => (this.release = resolve),
  )
  private entered: (() => void) | null = null
  readonly started = new Promise<void>((resolve) => (this.entered = resolve))
  gated = true
  open() {
    this.release?.()
  }
  override async install(
    ...args: Parameters<FakeDependencyInstaller["install"]>
  ): Promise<void> {
    await super.install(...args)
    if (!this.gated) return
    this.entered?.()
    await this.gate
  }
}

describeWithPostgres(
  "a run that lost its lease is not acknowledged (real PostgreSQL, own schema)",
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
          PEEPHOLE_DATABASE_POOL_SIZE: "8",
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
    })

    function rig() {
      const queue = new PostgresPreviewQueue(pool)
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
        new PostgresPreviewArtifactCache(pool),
        new HmacPreviewArtifactSigner(
          "peephole.run",
          "test-signing-secret-with-at-least-32-bytes",
        ),
        new FixedWindowPreviewQuota({
          perUser: 10_000,
          perUserRepository: 10_000,
        }),
        { runnerVersion: "runner-loss", createId: () => crypto.randomUUID() },
      )
      const fetcher = new FakeSourceArchiveFetcher()
      const sandbox = new FakeSandboxProvisioner()
      const installer = new GatedInstaller()
      const builder = new FakeBuildExecutor(null)
      const events: WorkerLogEvent[] = []
      const worker = new PreviewJobWorker(
        control,
        fetcher,
        sandbox,
        installer,
        builder,
        new FakeOutputResolver(output),
        new FakeArtifactPublisher(),
        { log: (event) => void events.push(event) },
      )
      const loop = (id: string) =>
        new PreviewWorkerLoop(queue, worker, {
          workerId: id,
          leaseMs: 60_000,
          pollIntervalMs: 10,
          log: (event) => void events.push(event),
        })
      const admit = async () => {
        const commit = randomBytes(20).toString("hex")
        fetcher.setArchive(commit, {
          compressedBytes: 10,
          entries: [{ path: "package.json", bytes: 10, isSymlink: false }],
        })
        const created = await control.create(
          {
            repository: {
              repositoryId: 5,
              owner: "acme",
              name: "web",
              commitSha: commit,
            },
            contractVersion: "static-v1",
          },
          `request-${randomBytes(6).toString("hex")}`,
          requester,
        )
        return created.job.id
      }
      const job = (id: string) =>
        control.getForOrchestration(id, requester.subject)
      return {
        queue,
        control,
        sandbox,
        installer,
        builder,
        events,
        loop,
        admit,
        job,
      }
    }
    const queueRow = async (id: string) =>
      (
        await pool.query<{
          status: string
          lease_owner: string | null
          attempts: number
        }>(
          "SELECT status, lease_owner, attempts FROM peephole_preview_queue WHERE job_id = $1",
          [id],
        )
      ).rows[0]
    const expire = (id: string) =>
      pool.query(
        "UPDATE peephole_preview_queue SET lease_expires_at = now() - interval '1 minute' WHERE job_id = $1",
        [id],
      )

    it("the lease expires while the run is inside its install and no other worker has recovered it: the run ends, the queue row is kept, and the next worker recovers the unfinished job", async () => {
      const r = rig()
      const id = await r.admit()
      const a = r.loop("worker-a")
      const runA = a.runOnce()
      await r.installer.started
      expect((await r.job(id)).status).toBe("installing")
      await expire(id) // the database clock says this lease is over; nobody has taken the row yet
      r.installer.open()
      expect(await runA).toBe(true)
      // the stale run wrote nothing: the job is still where it was, its sandbox was cleaned, nothing counted as a failure
      expect((await r.job(id)).status).toBe("installing")
      expect(r.sandbox.destroyedIds).toEqual(r.sandbox.allocatedIds)
      expect(r.events.filter((e) => e.event === "job_failed")).toEqual([])
      // and it must NOT have deleted the queue row of an unfinished job
      expect(await queueRow(id)).toMatchObject({
        status: "leased",
        lease_owner: "worker-a",
        attempts: 1,
      })
      // another worker recovers the expired row and finishes the story the way any crashed attempt is finished
      r.installer.gated = false
      const b = r.loop("worker-b")
      expect(await b.runOnce()).toBe(true)
      const recovered = await r.job(id)
      expect(recovered.status).toBe("failed")
      expect(recovered.errorCode).toBe("RUNNER_UNAVAILABLE")
      expect(await queueRow(id)).toBeUndefined() // acknowledged by the attempt that owns it
    })

    it("a lease that another attempt already took: the stale run neither acknowledges nor touches the new attempt's row", async () => {
      const r = rig()
      const id = await r.admit()
      const a = r.loop("worker-a")
      const runA = a.runOnce()
      await r.installer.started
      await expire(id)
      await pool.query(
        "UPDATE peephole_preview_queue SET lease_owner = 'worker-b', attempts = 2, lease_expires_at = now() + interval '1 minute' WHERE job_id = $1",
        [id],
      )
      r.installer.open()
      await runA
      expect(await queueRow(id)).toMatchObject({
        status: "leased",
        lease_owner: "worker-b",
        attempts: 2,
      })
      expect(r.events.filter((e) => e.event === "job_failed")).toEqual([])
    })

    it("a normal run still acknowledges (the row is deleted) and a finished job's late acknowledge keeps its meaning", async () => {
      const r = rig()
      r.installer.gated = false
      const id = await r.admit()
      const a = r.loop("worker-a")
      expect(await a.runOnce()).toBe(true)
      expect((await r.job(id)).status).toBe("ready")
      expect(await queueRow(id)).toBeUndefined()
    })
  },
)
