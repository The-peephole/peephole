import { randomUUID } from "node:crypto"
import type { QueryResultRow } from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { readPostgresConfig } from "../services/preview-api/postgres/config"
import { PgPoolDatabase } from "../services/preview-api/postgres/database"
import {
  PostgresPreviewArtifactCache,
  purgeExpiredPreviewArtifacts,
} from "../services/preview-api/postgres/artifactCache"
import { PostgresPreviewJobStore } from "../services/preview-api/postgres/jobStore"
import { applyPostgresMigrations } from "../services/preview-api/postgres/migrate"
import { PostgresProductionArtifactStore } from "../services/preview-api/postgres/productionArtifactStore"
import { PostgresPreviewQueue } from "../services/preview-api/postgres/queue"
import { ReadinessProbe, databaseCheck } from "../services/production/readiness"
import { PreviewControlPlane } from "../services/preview-api/controlPlane"
import {
  FixedWindowPreviewQuota,
  HmacPreviewArtifactSigner,
  InMemoryPreviewArtifactCache,
} from "../services/preview-api/inMemoryAdapters"
import type { StoredPreviewJob } from "../services/preview-api/ports"

const connectionString = process.env.PEEPHOLE_POSTGRES_TEST_URL
const describeWithPostgres = connectionString ? describe : describe.skip

describeWithPostgres("PostgreSQL integration", () => {
  let database: PgPoolDatabase
  const jobIds: string[] = []
  const productionArtifactIds: string[] = []

  beforeAll(async () => {
    database = new PgPoolDatabase(
      readPostgresConfig({
        PEEPHOLE_DATABASE_URL: connectionString,
        PEEPHOLE_DATABASE_POOL_SIZE: "4",
      }).pool,
    )
    await applyPostgresMigrations(database)
  })

  afterAll(async () => {
    if (!database) return

    for (const jobId of jobIds) {
      await database
        .query("DELETE FROM peephole_preview_jobs WHERE id = $1", [jobId])
        .catch(() => undefined)
    }
    for (const artifactId of productionArtifactIds) {
      await database
        .query(
          "DELETE FROM peephole_production_artifacts WHERE artifact_id = $1",
          [artifactId],
        )
        .catch(() => undefined)
    }
    await database.close()
  })

  it("persists jobs, gives one lease to one worker, and recovers an expired lease", async () => {
    const store = new PostgresPreviewJobStore(database)
    const queue = new PostgresPreviewQueue(database)
    const first = createJob()
    jobIds.push(first.id)

    await store.createOrGet({
      requesterId: first.requesterId,
      idempotencyKey: `request-${first.id}`,
      requestFingerprint: `fingerprint-${first.id}`,
      job: first,
    })
    // No separate enqueue: persistence must atomically admit the job to the queue.

    const now = new Date()
    const leases = await Promise.all([
      queue.lease("integration-worker-a", now, 1_000),
      queue.lease("integration-worker-b", now, 1_000),
    ])
    const winner = leases.find((lease) => lease !== null)

    expect(leases.filter((lease) => lease !== null)).toHaveLength(1)
    expect(winner?.job.jobId).toBe(first.id)
    await expect(
      queue.acknowledge(
        first.id,
        leases[0] ? "integration-worker-a" : "integration-worker-b",
        winner!.attempts,
      ),
    ).resolves.toBe(true)

    const second = createJob()
    jobIds.push(second.id)
    await store.createOrGet({
      requesterId: second.requesterId,
      idempotencyKey: `request-${second.id}`,
      requestFingerprint: `fingerprint-${second.id}`,
      job: second,
    })
    await queue.enqueue(toQueuedJob(second))
    const secondLeaseTime = new Date()

    await expect(
      queue.lease("integration-worker-a", secondLeaseTime, 1_000),
    ).resolves.toMatchObject({ attempts: 1 })
    const leasedRow = await database.query<LeaseExpiryRow>(
      `
        SELECT lease_expires_at
        FROM peephole_preview_queue
        WHERE job_id = $1
      `,
      [second.id],
    )
    const leaseExpiresAt = leasedRow.rows[0]?.lease_expires_at

    if (!leaseExpiresAt) {
      throw new Error("Expected the integration queue row to have a lease.")
    }

    await expect(
      queue.lease(
        "integration-worker-b",
        new Date(new Date(leaseExpiresAt).getTime() + 1),
        1_000,
      ),
    ).resolves.toMatchObject({
      job: { jobId: second.id },
      attempts: 2,
    })
    await expect(
      queue.acknowledge(second.id, "integration-worker-a", 1),
    ).resolves.toBe(false)
    await expect(
      queue.release(second.id, "integration-worker-a", new Date(), 1),
    ).resolves.toBe(false)
    await expect(
      queue.renew(second.id, "integration-worker-a", 1, 1000),
    ).resolves.toBe(false)
    await expect(
      queue.renew(second.id, "integration-worker-b", 2, 1000),
    ).resolves.toBe(true)
    await expect(
      queue.acknowledge(second.id, "integration-worker-b", 2),
    ).resolves.toBe(true)
  })

  it("commits one job and one delivery for concurrent identical requests", async () => {
    // Two concurrent attempts at the same logical request never share a
    // candidate row id -- PreviewControlPlane.create mints a fresh
    // crypto.randomUUID() per call before persistence is attempted, exactly
    // like the two candidates here. Only requesterId/idempotencyKey (the
    // createOrGet arbiter) are expected to collide.
    const first = createJob()
    const second = { ...createJob(), requesterId: first.requesterId }
    jobIds.push(first.id, second.id)
    const store = new PostgresPreviewJobStore(database)
    const idempotencyKey = `request-${first.id}`
    const input = {
      requesterId: first.requesterId,
      idempotencyKey,
      requestFingerprint: "same-request",
    }
    const results = await Promise.all([
      store.createOrGet({ ...input, job: first }),
      store.createOrGet({ ...input, job: second }),
    ])
    const created = results.filter((result) => result.created)
    expect(created).toHaveLength(1)
    const wonJobId = created[0]!.job.id
    const rows = await database.query(
      "SELECT job_id FROM peephole_preview_queue WHERE job_id = $1",
      [wonJobId],
    )
    expect(rows.rowCount).toBe(1)
    await database.query(
      "DELETE FROM peephole_preview_queue WHERE job_id = $1",
      [wonJobId],
    )
  })

  it("reports the terminal elapsed time on the database clock, once, only for a real transition", async () => {
    const store = new PostgresPreviewJobStore(database)
    const HOUR = 3_600_000
    const seen: Array<{ result: string; elapsedMs?: number }> = []
    const observe = (transition: { result: string; elapsedMs?: number }) => {
      seen.push(transition)
    }
    const admit = async (status: StoredPreviewJob["status"] = "queued") => {
      // createdAt is the API's clock and is deliberately wrong (a day in the past): it must not matter
      const job = {
        ...createJob(),
        status,
        createdAt: new Date(Date.now() - 24 * HOUR).toISOString(),
      }
      jobIds.push(job.id)
      await store.createOrGet({
        requesterId: job.requesterId,
        idempotencyKey: `request-${job.id}`,
        requestFingerprint: `fingerprint-${job.id}`,
        job,
      })
      return job
    }

    // ready: the queue row is two hours old on the database clock
    const done = await admit()
    await database.query(
      "UPDATE peephole_preview_queue SET created_at = now() - interval '2 hours' WHERE job_id = $1",
      [done.id],
    )
    const completed = await store.update(
      done.id,
      (job) => ({ ...job, status: "ready" }),
      observe,
    )
    expect(completed.status).toBe("ready")
    expect(seen).toHaveLength(1)
    expect(seen[0]?.result).toBe("ready")
    expect(seen[0]?.elapsedMs).toBeGreaterThanOrEqual(2 * HOUR)
    expect(seen[0]?.elapsedMs).toBeLessThan(2 * HOUR + 120_000)

    // a replay of the completion, and a later failure of a finished job, are not new terminal events
    await store.update(done.id, (job) => ({ ...job, status: "ready" }), observe)
    await store.update(
      done.id,
      (job) => ({ ...job, status: "failed" }),
      observe,
    )
    expect(seen).toHaveLength(1)

    // failed: observed as failed, same clock
    const broken = await admit()
    await database.query(
      "UPDATE peephole_preview_queue SET created_at = now() - interval '30 minutes' WHERE job_id = $1",
      [broken.id],
    )
    await store.update(
      broken.id,
      (job) => ({ ...job, status: "failed", errorCode: "BUILD_FAILED" }),
      observe,
    )
    expect(seen).toHaveLength(2)
    expect(seen[1]?.result).toBe("failed")
    expect(seen[1]?.elapsedMs).toBeGreaterThanOrEqual(30 * 60_000)
    expect(seen[1]?.elapsedMs).toBeLessThan(30 * 60_000 + 120_000)

    // progress is not a terminal event
    const running = await admit()
    await store.update(
      running.id,
      (job) => ({ ...job, status: "building" }),
      observe,
    )
    expect(seen).toHaveLength(2)

    // no queue row (already acknowledged): the transition is real but its duration is unknown, not 0
    const acknowledged = await admit()
    await database.query(
      "DELETE FROM peephole_preview_queue WHERE job_id = $1",
      [acknowledged.id],
    )
    await store.update(
      acknowledged.id,
      (job) => ({ ...job, status: "ready" }),
      observe,
    )
    expect(seen).toHaveLength(3)
    expect(seen[2]).toEqual({ result: "ready" })

    // a queue row from the future (the clock went back): unknown, not 0
    const skewed = await admit()
    await database.query(
      "UPDATE peephole_preview_queue SET created_at = now() + interval '1 hour' WHERE job_id = $1",
      [skewed.id],
    )
    await store.update(
      skewed.id,
      (job) => ({ ...job, status: "ready" }),
      observe,
    )
    expect(seen).toHaveLength(4)
    expect(seen[3]).toEqual({ result: "ready" })

    // the same terminal update without an observer works, and a replay with one measures nothing
    const quiet = await admit()
    expect(
      (await store.update(quiet.id, (job) => ({ ...job, status: "ready" })))
        .status,
    ).toBe("ready")
    await store.update(
      quiet.id,
      (job) => ({ ...job, status: "ready" }),
      observe,
    )
    expect(seen).toHaveLength(4)

    // an update that throws rolls back and is not observed
    const rejected = await admit()
    await expect(
      store.update(
        rejected.id,
        () => {
          throw new Error("invalid transition")
        },
        observe,
      ),
    ).rejects.toThrow("invalid transition")
    expect(seen).toHaveLength(4)
    expect((await store.get(rejected.id))?.status).toBe("queued")
  })

  it("reports queue wait on the database clock for fresh, retried and recovered leases", async () => {
    const store = new PostgresPreviewJobStore(database)
    const queue = new PostgresPreviewQueue(database)
    const job = createJob()
    jobIds.push(job.id)
    await store.createOrGet({
      requesterId: job.requesterId,
      idempotencyKey: `request-${job.id}`,
      requestFingerprint: `fingerprint-${job.id}`,
      job,
    })
    const HOUR = 3_600_000
    const age = async (column: string, interval: string) => {
      await database.query(
        `UPDATE peephole_preview_queue
         SET ${column} = now() - interval '${interval}'
         WHERE job_id = $1`,
        [job.id],
      )
    }

    // First attempt: time since the job was enqueued. Backdate it so that this
    // job is the oldest runnable row and the measurement is deterministic.
    await age("created_at", "1 hour")
    await age("available_at", "1 hour")
    // The worker clock is two hours ahead of the database: the wait must still
    // be measured on the database clock (about one hour), not inflated.
    const fresh = await queue.lease(
      "integration-wait-a",
      new Date(Date.now() + 2 * HOUR),
      5_000,
    )
    expect(fresh?.job.jobId).toBe(job.id)
    expect(fresh?.attempts).toBe(1)
    expect(fresh?.queueWaitMs).toBeGreaterThanOrEqual(HOUR)
    expect(fresh?.queueWaitMs).toBeLessThan(HOUR + 120_000)

    // Retry after release: measured from when the retry became available, not
    // from the original enqueue and not including the retry delay.
    await expect(
      queue.release(
        job.id,
        "integration-wait-a",
        new Date(Date.now() - 2 * HOUR),
        1,
      ),
    ).resolves.toBe(true)
    const retried = await queue.lease("integration-wait-a", new Date(), 5_000)
    expect(retried?.attempts).toBe(2)
    expect(retried?.queueWaitMs).toBeGreaterThanOrEqual(2 * HOUR)
    expect(retried?.queueWaitMs).toBeLessThan(2 * HOUR + 120_000)

    // Recovery of an expired lease: measured from the moment it expired.
    await age("lease_expires_at", "30 minutes")
    const recovered = await queue.lease("integration-wait-b", new Date(), 5_000)
    expect(recovered?.attempts).toBe(3)
    expect(recovered?.queueWaitMs).toBeGreaterThanOrEqual(HOUR / 2)
    expect(recovered?.queueWaitMs).toBeLessThan(HOUR / 2 + 120_000)

    await expect(
      queue.acknowledge(job.id, "integration-wait-b", 3),
    ).resolves.toBe(true)
  })

  it("readiness: the database check follows a real pool, including a closed one", async () => {
    const pool = new PgPoolDatabase(
      readPostgresConfig({
        PEEPHOLE_DATABASE_URL: connectionString,
        PEEPHOLE_DATABASE_POOL_SIZE: "2",
      }).pool,
    )
    const lines: string[] = []
    const probe = new ReadinessProbe({
      checks: [databaseCheck([() => pool.ping()])],
      cacheMs: 0,
      log: (line) => lines.push(line),
    })
    await expect(probe.isReady()).resolves.toBe(true)
    await pool.close()
    await expect(probe.isReady()).resolves.toBe(false)
    await expect(probe.isReady()).resolves.toBe(false)
    expect(lines).toEqual([
      "[peephole] readiness: ready",
      "[peephole] readiness: not ready (database)",
    ])
  })

  describe("artifact cache purge", () => {
    const HOUR = 3_600_000
    const cacheKeys: string[] = []
    const newKey = (label: string) => {
      const key = `purge-${label}-${randomUUID()}`
      cacheKeys.push(key)
      return key
    }
    const insert = (key: string, expiresInMs: number) =>
      database.query(
        `INSERT INTO peephole_preview_artifacts (cache_key, artifact_id, expires_at, updated_at)
         VALUES ($1, $2, now() + ($3::double precision * interval '1 millisecond'), now())`,
        [key, `artifact-${randomUUID()}`, expiresInMs],
      )
    const rowExists = async (key: string) =>
      (
        await database.query(
          "SELECT 1 FROM peephole_preview_artifacts WHERE cache_key = $1",
          [key],
        )
      ).rows.length === 1

    afterAll(async () => {
      for (const key of cacheKeys) {
        await database
          .query(
            "DELETE FROM peephole_preview_artifacts WHERE cache_key = $1",
            [key],
          )
          .catch(() => undefined)
      }
    })

    it("removes only rows expired beyond the grace period, in bounded batches", async () => {
      const cache = new PostgresPreviewArtifactCache(database)
      const old = Array.from({ length: 5 }, (_u, i) => newKey(`old${i}`))
      const recent = newKey("recent")
      const live = newKey("live")
      for (const key of old) await insert(key, -3 * HOUR)
      await insert(recent, -10 * 60_000) // expired, but inside the 1 h grace
      await insert(live, HOUR)

      // one statement of 2 rows per call is a bound, not a limit on the total
      const first = await purgeExpiredPreviewArtifacts(cache, {
        batchSize: 2,
        maxBatches: 1,
      })
      expect(first).toBeLessThanOrEqual(2)
      await purgeExpiredPreviewArtifacts(cache, {
        batchSize: 2,
        maxBatches: 50,
      })

      for (const key of old) expect(await rowExists(key)).toBe(false)
      expect(await rowExists(recent)).toBe(true)
      expect(await rowExists(live)).toBe(true)
      await expect(cache.get(live, new Date())).resolves.not.toBeNull()
    })

    it("an older build that publishes late cannot replace a newer mapping, a newer one can", async () => {
      const cache = new PostgresPreviewArtifactCache(database)
      const key = newKey("fence")
      await cache.put(key, "artifact-new", new Date(Date.now() + 2 * HOUR))
      await cache.put(key, "artifact-stale", new Date(Date.now() + HOUR))
      await expect(cache.get(key, new Date())).resolves.toMatchObject({
        artifactId: "artifact-new",
      })
      await cache.put(key, "artifact-newer", new Date(Date.now() + 3 * HOUR))
      await expect(cache.get(key, new Date())).resolves.toMatchObject({
        artifactId: "artifact-newer",
      })
      // concurrent publishers: the surviving entry is the one that expires last, in every order
      const racing = newKey("race")
      const times = [1, 5, 3, 4, 2].map((h) => new Date(Date.now() + h * HOUR))
      await Promise.all(
        times.map((expires, i) =>
          cache.put(racing, `artifact-${String(i)}`, expires),
        ),
      )
      const winner = await cache.get(racing, new Date())
      expect(winner?.artifactId).toBe("artifact-1")
    })

    it("a lookup after the purge is a miss and the entry can be written again", async () => {
      const cache = new PostgresPreviewArtifactCache(database)
      const key = newKey("again")
      await insert(key, -2 * HOUR)
      await expect(cache.get(key, new Date())).resolves.toBeNull() // expired already
      await purgeExpiredPreviewArtifacts(cache)
      expect(await rowExists(key)).toBe(false)
      await expect(cache.get(key, new Date())).resolves.toBeNull()
      const later = new Date(Date.now() + HOUR)
      await cache.put(key, "artifact-new", later)
      await expect(cache.get(key, new Date())).resolves.toMatchObject({
        artifactId: "artifact-new",
      })
    })

    it("a concurrent refresh is never lost to a purge", async () => {
      const cache = new PostgresPreviewArtifactCache(database)
      for (let round = 0; round < 5; round += 1) {
        const keys = Array.from({ length: 20 }, (_u, i) =>
          newKey(`race${round}-${i}`),
        )
        for (const key of keys) await insert(key, -3 * HOUR)
        const refreshed = new Date(Date.now() + HOUR)
        await Promise.all([
          purgeExpiredPreviewArtifacts(cache, { batchSize: 3 }),
          purgeExpiredPreviewArtifacts(cache, { batchSize: 7 }),
          ...keys.map((key) => cache.put(key, `artifact-${key}`, refreshed)),
        ])
        for (const key of keys) {
          await expect(cache.get(key, new Date())).resolves.toMatchObject({
            artifactId: `artifact-${key}`,
          })
        }
      }
    })

    it("concurrent purges together leave no expired row behind", async () => {
      const cache = new PostgresPreviewArtifactCache(database)
      const keys = Array.from({ length: 30 }, (_u, i) => newKey(`dup${i}`))
      for (const key of keys) await insert(key, -4 * HOUR)
      const counts = await Promise.all([
        purgeExpiredPreviewArtifacts(cache, { batchSize: 4 }),
        purgeExpiredPreviewArtifacts(cache, { batchSize: 4 }),
        purgeExpiredPreviewArtifacts(cache, { batchSize: 4 }),
      ])
      const remaining = await database.query(
        "SELECT count(*)::int AS n FROM peephole_preview_artifacts WHERE cache_key = ANY($1)",
        [keys],
      )
      expect((remaining.rows[0] as { n: number }).n).toBe(0)
      expect(counts.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(30)
    })
  })

  it("rolls back job persistence when queue insertion cannot commit", async () => {
    const job = createJob()
    jobIds.push(job.id)
    const store = new PostgresPreviewJobStore({
      query: database.query.bind(database),
      ping: database.ping.bind(database),
      close: async () => undefined,
      transaction: (operation) =>
        database.transaction((client) =>
          operation({
            query: async (sql, values) => {
              const result = await client.query(sql, values)
              if (sql.includes("INSERT INTO peephole_preview_queue"))
                throw new Error("simulated transaction failure")
              return result as never
            },
          }),
        ),
    })
    await expect(
      store.createOrGet({
        requesterId: job.requesterId,
        idempotencyKey: `request-${job.id}`,
        requestFingerprint: "rollback",
        job,
      }),
    ).rejects.toThrow("simulated transaction failure")
    expect(await store.get(job.id)).toBeNull()
    expect(
      (
        await database.query(
          "SELECT job_id FROM peephole_preview_queue WHERE job_id = $1",
          [job.id],
        )
      ).rowCount,
    ).toBe(0)
  })

  it("observes cancellation from another control-plane connection", async () => {
    const job = createJob()
    jobIds.push(job.id)
    const otherDatabase = new PgPoolDatabase(
      readPostgresConfig({ PEEPHOLE_DATABASE_URL: connectionString }).pool,
    )
    const makeControl = (db: PgPoolDatabase) =>
      new PreviewControlPlane(
        { resolve: async () => job.plan },
        new PostgresPreviewJobStore(db),
        new PostgresPreviewQueue(db),
        new InMemoryPreviewArtifactCache(),
        new HmacPreviewArtifactSigner(
          "peephole.run",
          "test-secret-at-least-thirty-two-bytes",
        ),
        new FixedWindowPreviewQuota(),
        { runnerVersion: "test" },
      )
    try {
      await new PostgresPreviewJobStore(database).createOrGet({
        requesterId: job.requesterId,
        idempotencyKey: `request-${job.id}`,
        requestFingerprint: "cancel-test",
        job,
      })
      const workerControl = makeControl(database)
      await workerControl.startWorkerJob(job.id)
      expect(await workerControl.isWorkerJobActive(job.id)).toBe(true)
      await makeControl(otherDatabase).cancel(job.id, {
        subject: job.requesterId,
        ip: "127.0.0.1",
      })
      expect(await workerControl.isWorkerJobActive(job.id)).toBe(false)
      expect(
        (await new PostgresPreviewJobStore(otherDatabase).get(job.id))?.status,
      ).toBe("cancelled")
    } finally {
      await otherDatabase.close()
    }
  })

  it("PostgresProductionArtifactStore never shrinks an artifact's persisted expiry", async () => {
    const artifactId = `artifact-${randomUUID()}`
    productionArtifactIds.push(artifactId)
    const store = new PostgresProductionArtifactStore(database)
    const longExpiry = new Date(Date.now() + 60_000)
    const shortExpiry = new Date(Date.now() + 5_000)

    await store.upsertMaxExpiry(artifactId, longExpiry)
    // A build-cache hit re-signing the same artifact for a new job with a
    // shorter expiry than it already has must not cut the persisted
    // expiry short -- this is exactly the real SQL (GREATEST(...) in an
    // ON CONFLICT DO UPDATE), not just application-level logic, so it's
    // worth proving against a real database.
    await store.upsertMaxExpiry(artifactId, shortExpiry)

    const metadata = await store.get(artifactId)
    expect(metadata?.expiresAt.getTime()).toBe(longExpiry.getTime())

    // ... but a *later*, longer expiry still extends it.
    const longerExpiry = new Date(Date.now() + 120_000)
    await store.upsertMaxExpiry(artifactId, longerExpiry)
    expect((await store.get(artifactId))?.expiresAt.getTime()).toBe(
      longerExpiry.getTime(),
    )
  })

  it("PostgresProductionArtifactStore lists expired artifacts and conditionally deletes them", async () => {
    const expiredId = `artifact-${randomUUID()}`
    const activeId = `artifact-${randomUUID()}`
    productionArtifactIds.push(expiredId, activeId)
    const store = new PostgresProductionArtifactStore(database)
    const now = new Date()

    await store.upsertMaxExpiry(expiredId, new Date(now.getTime() - 1_000))
    await store.upsertMaxExpiry(activeId, new Date(now.getTime() + 60_000))

    const expired = await store.listExpired(now)
    expect(expired).toContain(expiredId)
    expect(expired).not.toContain(activeId)

    await expect(store.deleteIfStillExpired(expiredId, now)).resolves.toBe(true)
    expect(await store.get(expiredId)).toBeNull()
    expect(await store.get(activeId)).not.toBeNull()
  })

  it("PostgresProductionArtifactStore.deleteIfStillExpired refuses to delete a row a concurrent sign() just extended -- the reaper/re-sign race", async () => {
    // This is the real SQL a ProductionArtifactHost.reap() candidate check
    // runs against: `listExpired()` gave a stale snapshot; by the time the
    // conditional DELETE actually runs, a concurrent upsertMaxExpiry() (a
    // build-cache hit re-signing the same artifact) may have already
    // extended it into the future. The atomic `WHERE expires_at <= $2`
    // must see that and refuse to delete, not the stale snapshot.
    const artifactId = `artifact-${randomUUID()}`
    productionArtifactIds.push(artifactId)
    const store = new PostgresProductionArtifactStore(database)
    const now = new Date()

    await store.upsertMaxExpiry(artifactId, new Date(now.getTime() - 1_000))
    const staleCandidates = await store.listExpired(now)
    expect(staleCandidates).toContain(artifactId)

    // The race: a concurrent sign() lands between the listing above and
    // the delete attempt below.
    await store.upsertMaxExpiry(artifactId, new Date(now.getTime() + 60_000))

    await expect(store.deleteIfStillExpired(artifactId, now)).resolves.toBe(
      false,
    )
    expect((await store.get(artifactId))?.expiresAt.getTime()).toBe(
      now.getTime() + 60_000,
    )
  })

  it("applyPostgresMigrations is safe to run again against an already-migrated database", async () => {
    // beforeAll already ran every migration once to set this schema up;
    // production runs applyPostgresMigrations() on every process start,
    // against a database that already has 001 (and, after this change,
    // 002) applied -- this proves that repeat is a genuine no-op, not
    // just that a fresh, empty schema accepts the SQL once.
    const artifactId = `artifact-${randomUUID()}`
    productionArtifactIds.push(artifactId)
    const store = new PostgresProductionArtifactStore(database)
    const expiresAt = new Date(Date.now() + 60_000)
    await store.upsertMaxExpiry(artifactId, expiresAt)

    await expect(applyPostgresMigrations(database)).resolves.toBeUndefined()
    await expect(applyPostgresMigrations(database)).resolves.toBeUndefined()

    // Existing data untouched by re-running CREATE TABLE/INDEX IF NOT
    // EXISTS migrations a second and third time.
    expect((await store.get(artifactId))?.expiresAt.getTime()).toBe(
      expiresAt.getTime(),
    )
  })
})

interface LeaseExpiryRow extends QueryResultRow {
  lease_expires_at: Date | string
}

function createJob(): StoredPreviewJob {
  const id = randomUUID()
  const now = new Date()
  const repository = {
    repositoryId: Math.floor(Math.random() * 1_000_000_000) + 1,
    owner: "peephole-integration",
    name: "fixture",
    commitSha: "0123456789abcdef0123456789abcdef01234567",
  }

  return {
    id,
    requesterId: `integration-${id}`,
    repository,
    plan: {
      contractVersion: "static-v1",
      repository,
      sourceRoot: ".",
      packageManager: "none",
      installCommand: null,
      buildCommand: null,
      outputDirectory: ".",
    },
    cacheKey: `cache-${id}`,
    cacheStatus: "miss",
    status: "queued",
    artifact: null,
    errorCode: null,
    errorMessage: null,
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 60_000).toISOString(),
  }
}

function toQueuedJob(job: StoredPreviewJob) {
  return {
    jobId: job.id,
    repository: job.repository,
    plan: job.plan,
    cacheKey: job.cacheKey,
  }
}
