/**
 * Lease-attempt fencing against a real PostgreSQL (runs when PEEPHOLE_POSTGRES_TEST_URL is set), in its OWN schema.
 * Orders are forced with explicit barriers (a transaction held open from another connection, a gate between two
 * statements of the product's transaction), never with sleeps. See docs/SINGLEFLIGHT_DESIGN.md 5.4.
 */
import { randomBytes } from "node:crypto"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import { PreviewControlPlane } from "../services/preview-api/controlPlane"
import { LeaseLostError } from "../services/preview-api/errors"
import {
  FixedWindowPreviewQuota,
  HmacPreviewArtifactSigner,
} from "../services/preview-api/inMemoryAdapters"
import { PostgresPreviewArtifactCache } from "../services/preview-api/postgres/artifactCache"
import { readPostgresConfig } from "../services/preview-api/postgres/config"
import {
  PgPoolDatabase,
  type PostgresDatabase,
  type SqlExecutor,
} from "../services/preview-api/postgres/database"
import { PostgresPreviewJobStore } from "../services/preview-api/postgres/jobStore"
import { applyPostgresMigrations } from "../services/preview-api/postgres/migrate"
import { PostgresPreviewQueue } from "../services/preview-api/postgres/queue"
import type { LeaseFence } from "../services/preview-api/ports"
import type {
  BuildPlan,
  CreatePreviewJobRequest,
  PreviewRepositoryRef,
} from "../types/preview"

const connectionString = process.env.PEEPHOLE_POSTGRES_TEST_URL
const describeWithPostgres = connectionString ? describe : describe.skip
const SCHEMA = `fence_test_${randomBytes(6).toString("hex")}`
const requester = { subject: "user-1", ip: "203.0.113.10" }

/** Wraps the pool so a test can hold the product's transaction between two statements or make one fail. */
class GatedDatabase implements PostgresDatabase {
  before: ((text: string) => Promise<void>) | undefined
  constructor(private readonly inner: PgPoolDatabase) {}
  query: PostgresDatabase["query"] = (text, values) =>
    this.inner.query(text, values)
  async transaction<T>(
    operation: (client: SqlExecutor) => Promise<T>,
  ): Promise<T> {
    return this.inner.transaction((client) =>
      operation({
        query: async (text, values) => {
          await this.before?.(text)
          return client.query(text, values)
        },
      }),
    )
  }
  ping = () => this.inner.ping()
  close = () => this.inner.close()
}

describeWithPostgres(
  "lease-attempt fencing (real PostgreSQL, own schema)",
  () => {
    let admin: PgPoolDatabase
    let pool: PgPoolDatabase
    let database: GatedDatabase
    let queue: PostgresPreviewQueue
    let control: PreviewControlPlane
    let cache: PostgresPreviewArtifactCache
    let terminal: Array<{ result: string; elapsed: number | undefined }>
    let sequence = 0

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
      database = new GatedDatabase(pool)
      queue = new PostgresPreviewQueue(database)
      cache = new PostgresPreviewArtifactCache(database)
      control = new PreviewControlPlane(
        {
          resolve: async (
            repository: PreviewRepositoryRef,
          ): Promise<BuildPlan> => ({
            contractVersion: "static-v1",
            repository,
            sourceRoot: ".",
            packageManager: "none",
            installCommand: null,
            buildCommand: null,
            outputDirectory: ".",
          }),
        },
        new PostgresPreviewJobStore(database, {
          publishMappingAtomically: true,
        }),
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
        { runnerVersion: "runner-fence", createId: () => crypto.randomUUID() },
      )
      terminal = []
      control.setLatencyObserver({
        record: (result, elapsed) => void terminal.push({ result, elapsed }),
      })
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
      database.before = undefined
      terminal.length = 0
      await pool.query("DELETE FROM peephole_preview_jobs")
      await pool.query("DELETE FROM peephole_preview_artifacts")
    })

    /** A queued job (admission) for a repository whose commit decides its cache key. */
    async function admit(commit = randomBytes(20).toString("hex")) {
      const repository: PreviewRepositoryRef = {
        repositoryId: 7,
        owner: "acme",
        name: "web",
        commitSha: commit,
      }
      const request: CreatePreviewJobRequest = {
        repository,
        contractVersion: "static-v1",
      }
      const created = await control.create(
        request,
        `request-${String(++sequence).padStart(12, "0")}`,
        requester,
      )
      return { id: created.job.id, request, commit }
    }
    const leaseOf = async (worker: string, expectId: string) => {
      const lease = await queue.lease(worker, new Date(), 60_000)
      expect(lease?.job.jobId).toBe(expectId)
      return {
        fence: {
          workerId: worker,
          attempt: lease?.attempts ?? 0,
        } satisfies LeaseFence,
        cacheKey: lease?.job.cacheKey ?? "",
      }
    }
    const expire = (id: string) =>
      pool.query(
        "UPDATE peephole_preview_queue SET lease_expires_at = now() - interval '1 minute' WHERE job_id = $1",
        [id],
      )
    const status = async (id: string) =>
      (await control.getForOrchestration(id, requester.subject)).status
    const mapping = async (cacheKey: string) => cache.get(cacheKey, new Date())
    const toPublishing = async (id: string, fence: LeaseFence) => {
      expect(await control.startWorkerJob(id, false, false, fence)).toBe(true)
      await control.markPhase(id, "installing", fence)
      await control.markPhase(id, "building", fence)
      await control.markPhase(id, "publishing", fence)
    }
    const waitUntil = async (condition: () => Promise<boolean>) => {
      for (let i = 0; i < 2000; i += 1) {
        if (await condition()) return
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      throw new Error("condition not reached")
    }
    const lockWaiters = async () =>
      Number(
        (
          await pool.query<{ n: string }>(
            "SELECT count(*)::text AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()",
          )
        ).rows[0]?.n,
      )

    it("a new attempt holds the lease but has not recovered the job yet: the old worker cannot publish (the job is still 'publishing')", async () => {
      const { id } = await admit()
      const a = await leaseOf("worker-a", id)
      await toPublishing(id, a.fence)
      await expire(id)
      const b = await leaseOf("worker-b", id)
      expect(b.fence.attempt).toBe(2)
      expect(await status(id)).toBe("publishing")
      await expect(
        control.complete(id, "artifact-stale", a.fence),
      ).rejects.toBeInstanceOf(LeaseLostError)
      // nothing was written: the job is untouched, no mapping, no terminal observation
      expect(await status(id)).toBe("publishing")
      expect(await mapping(a.cacheKey)).toBeNull()
      expect(terminal).toEqual([])
      // the new attempt then recovers the job as before
      expect(await control.startWorkerJob(id, true, false, b.fence)).toBe(false)
      expect(await status(id)).toBe("failed")
      expect(terminal.map((t) => t.result)).toEqual(["failed"])
    })

    it("an expired lease (database clock) is not enough to publish, and the application clock plays no part", async () => {
      const { id } = await admit()
      const a = await leaseOf("worker-a", id)
      await toPublishing(id, a.fence)
      await expire(id)
      await expect(
        control.complete(id, "artifact-late", a.fence),
      ).rejects.toBeInstanceOf(LeaseLostError)
      expect(await status(id)).toBe("publishing")
      // (the first job's expired row would be the oldest runnable row: remove it so the next lease is the new job)
      await pool.query("DELETE FROM peephole_preview_jobs WHERE id = $1", [id])
      // a live lease publishes even though the control plane's own clock is two hours ahead
      const other = await admit()
      const o = await leaseOf("worker-o", other.id)
      await toPublishing(other.id, o.fence)
      const skewed = new PreviewControlPlane(
        {
          resolve: async () => {
            throw new Error("unused")
          },
        },
        new PostgresPreviewJobStore(database, {
          publishMappingAtomically: true,
        }),
        queue,
        cache,
        new HmacPreviewArtifactSigner(
          "peephole.run",
          "test-signing-secret-with-at-least-32-bytes",
        ),
        new FixedWindowPreviewQuota({}),
        {
          runnerVersion: "runner-fence",
          now: () => new Date(Date.now() + 2 * 3_600_000),
        },
      )
      await expect(
        skewed.complete(other.id, "artifact-ok", o.fence),
      ).resolves.toMatchObject({ status: "ready" })
    })

    it("every other worker state change of a stale attempt is rejected and writes nothing", async () => {
      const { id } = await admit()
      const a = await leaseOf("worker-a", id)
      expect(await control.startWorkerJob(id, false, false, a.fence)).toBe(true)
      await expire(id)
      await leaseOf("worker-b", id)
      // a cached artifact exists, so completeFromCache really reaches its state change
      await cache.put(
        a.cacheKey,
        "artifact-seed",
        new Date(Date.now() + 3_600_000),
      )
      const before = await status(id)
      await expect(
        control.markPhase(id, "installing", a.fence),
      ).rejects.toBeInstanceOf(LeaseLostError)
      await expect(
        control.failWorkerJob(id, "BUILD_FAILED", a.fence),
      ).rejects.toBeInstanceOf(LeaseLostError)
      await expect(
        control.startWorkerJob(id, false, false, a.fence),
      ).rejects.toBeInstanceOf(LeaseLostError)
      await expect(
        control.completeFromCache(id, a.fence),
      ).rejects.toBeInstanceOf(LeaseLostError)
      expect(await status(id)).toBe(before)
      expect(terminal).toEqual([])
    })

    it("a stale worker and the valid worker of another job with the same key race to publish: the valid mapping always wins", async () => {
      for (let round = 0; round < 8; round += 1) {
        await pool.query("DELETE FROM peephole_preview_jobs")
        await pool.query("DELETE FROM peephole_preview_artifacts")
        terminal.length = 0
        const commit = randomBytes(20).toString("hex")
        const stale = await admit(commit)
        const valid = await admit(commit)
        const a = await leaseOf("worker-a", stale.id)
        await toPublishing(stale.id, a.fence)
        await expire(stale.id)
        await leaseOf("worker-c", stale.id) // the stale job is now held by attempt 2
        const b = await leaseOf("worker-b", valid.id)
        await toPublishing(valid.id, b.fence)
        const results = await Promise.allSettled([
          control.complete(stale.id, "artifact-stale", a.fence),
          control.complete(valid.id, "artifact-valid", b.fence),
        ])
        expect(results[0]?.status).toBe("rejected")
        expect(results[1]?.status).toBe("fulfilled")
        expect((await mapping(b.cacheKey))?.artifactId).toBe("artifact-valid")
        expect(await status(stale.id)).toBe("publishing")
        expect(await status(valid.id)).toBe("ready")
        expect(terminal.map((t) => t.result)).toEqual(["ready_miss"])
      }
    })

    it("a valid leader publishes the job and its mapping together, observed once after the commit; a follower reuses it with its own artifact", async () => {
      const commit = randomBytes(20).toString("hex")
      const leader = await admit(commit)
      const follower = await admit(commit)
      const a = await leaseOf("worker-a", leader.id)
      await toPublishing(leader.id, a.fence)
      await control.complete(leader.id, "artifact-leader", a.fence)
      expect((await mapping(a.cacheKey))?.artifactId).toBe("artifact-leader")
      expect(terminal).toHaveLength(1)
      expect(terminal[0]?.result).toBe("ready_miss")
      expect(typeof terminal[0]?.elapsed).toBe("number")
      // a second completion of the same job is a rejected transition and is not observed again
      await expect(
        control.complete(leader.id, "artifact-again", a.fence),
      ).rejects.toMatchObject({ code: "INVALID_TRANSITION" })
      expect(terminal).toHaveLength(1)
      // the follower (another job, same key) completes from the cache under its own lease
      expect(
        await queue.acknowledge(leader.id, "worker-a", a.fence.attempt),
      ).toBe(true)
      const f = await leaseOf("worker-f", follower.id)
      expect(
        await control.startWorkerJob(follower.id, false, false, f.fence),
      ).toBe(true)
      expect(await control.completeFromCache(follower.id, f.fence)).toBe(true)
      const job = await control.getForOrchestration(
        follower.id,
        requester.subject,
      )
      expect(job.status).toBe("ready")
      expect(job.artifact?.url).toContain(follower.id)
      expect(terminal).toHaveLength(2)
    })

    it("a cancelled job: the leader's completion is a rejected transition (not a lost lease), nothing is published, recovery does nothing", async () => {
      const { id } = await admit()
      const a = await leaseOf("worker-a", id)
      await toPublishing(id, a.fence)
      await control.cancel(id, requester)
      expect(await status(id)).toBe("cancelled")
      await expect(
        control.complete(id, "artifact-x", a.fence),
      ).rejects.toMatchObject({ code: "INVALID_TRANSITION" })
      expect(await mapping(a.cacheKey)).toBeNull()
      expect(terminal).toEqual([])
      // the cancelled queue row is no longer leased: a worker that still held it is fenced out as well
      await expect(
        control.markPhase(id, "building", a.fence),
      ).rejects.toBeInstanceOf(LeaseLostError)
      expect(await control.startWorkerJob(id, true, false)).toBe(false)
    })

    it("a failure while publishing rolls everything back: still publishing, no mapping, no observation; the retry publishes once", async () => {
      const { id } = await admit()
      const a = await leaseOf("worker-a", id)
      await toPublishing(id, a.fence)
      let armed = true
      database.before = async (text) => {
        if (armed && text.includes("INSERT INTO peephole_preview_artifacts")) {
          armed = false
          throw new Error("injected failure of the mapping upsert")
        }
      }
      await expect(control.complete(id, "artifact-1", a.fence)).rejects.toThrow(
        "injected failure",
      )
      expect(await status(id)).toBe("publishing")
      expect(await mapping(a.cacheKey)).toBeNull()
      expect(terminal).toEqual([])
      await control.complete(id, "artifact-1", a.fence)
      expect(await status(id)).toBe("ready")
      expect((await mapping(a.cacheKey))?.artifactId).toBe("artifact-1")
      expect(terminal).toHaveLength(1)
    })

    it("barrier: a recovery that wants the queue row while a publication is in flight waits for it, so the publication is ordered first", async () => {
      const { id } = await admit()
      const f = await leaseOf("worker-f", id)
      await toPublishing(id, f.fence)
      let reached!: () => void
      const reachedPromise = new Promise<void>((resolve) => (reached = resolve))
      let release!: () => void
      const gate = new Promise<void>((resolve) => (release = resolve))
      // the product's transaction is held at its job UPDATE: the fence check (FOR SHARE on the queue row) is behind it
      database.before = async (text) => {
        if (text.includes("UPDATE peephole_preview_jobs")) {
          reached()
          await gate
        }
      }
      const publication = control.complete(id, "artifact-f", f.fence)
      await reachedPromise
      database.before = undefined
      // a recovery (a new attempt with a fresh lease) wants the same row and must wait for the share lock
      const recovery = pool.query(
        "UPDATE peephole_preview_queue SET lease_expires_at = now() + interval '1 minute', lease_owner = 'worker-r', attempts = attempts + 1 WHERE job_id = $1",
        [id],
      )
      await waitUntil(async () => (await lockWaiters()) >= 1)
      release()
      await expect(publication).resolves.toMatchObject({ status: "ready" })
      await recovery
      // publication first, recovery second: the mapping stands and the recovered attempt finds a finished job
      expect((await mapping(f.cacheKey))?.artifactId).toBe("artifact-f")
      expect(
        await control.startWorkerJob(id, true, false, {
          workerId: "worker-r",
          attempt: f.fence.attempt + 1,
        }),
      ).toBe(false)
      expect(await status(id)).toBe("ready")
      expect(terminal.map((t) => t.result)).toEqual(["ready_miss"])
    })

    it("barrier: when the recovery commits first, the old worker's publication that was waiting for the fence is rejected", async () => {
      const { id } = await admit()
      const a = await leaseOf("worker-a", id)
      await toPublishing(id, a.fence)
      let recovered!: () => void
      const recoveredPromise = new Promise<void>(
        (resolve) => (recovered = resolve),
      )
      let finish!: () => void
      const hold = new Promise<void>((resolve) => (finish = resolve))
      // another connection holds the queue row: this is a recovery transaction that has updated it and not committed yet
      const recovery = pool.transaction(async (client) => {
        await client.query(
          "UPDATE peephole_preview_queue SET lease_owner = 'worker-b', attempts = 2 WHERE job_id = $1",
          [id],
        )
        recovered()
        await hold
      })
      await recoveredPromise
      const publication = control.complete(id, "artifact-stale", a.fence)
      const settled = publication.then(
        () => "published",
        (error: unknown) =>
          error instanceof LeaseLostError ? "lease lost" : "other error",
      )
      await waitUntil(async () => (await lockWaiters()) >= 1) // the fence check is waiting for the recovery
      finish()
      await recovery
      expect(await settled).toBe("lease lost")
      expect(await status(id)).toBe("publishing")
      expect(await mapping(a.cacheKey)).toBeNull()
      expect(terminal).toEqual([])
    })
  },
)
