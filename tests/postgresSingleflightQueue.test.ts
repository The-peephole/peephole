/**
 * Singleflight lease arbitration against a real PostgreSQL (runs when PEEPHOLE_POSTGRES_TEST_URL is set).
 * It works in its OWN schema (search_path of every connection), so it cannot lease another test's rows and
 * another test cannot lease its rows; the schema is dropped at the end.
 */
import { randomBytes, randomUUID } from "node:crypto"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import { readPostgresConfig } from "../services/preview-api/postgres/config"
import { PgPoolDatabase } from "../services/preview-api/postgres/database"
import { PostgresPreviewJobStore } from "../services/preview-api/postgres/jobStore"
import { applyPostgresMigrations } from "../services/preview-api/postgres/migrate"
import { PostgresPreviewQueue } from "../services/preview-api/postgres/queue"
import type { StoredPreviewJob } from "../services/preview-api/ports"

const connectionString = process.env.PEEPHOLE_POSTGRES_TEST_URL
const describeWithPostgres = connectionString ? describe : describe.skip

const newKey = () => randomBytes(32).toString("hex")
const SCHEMA = `sf_test_${randomBytes(6).toString("hex")}`

function job(cacheKey: string): StoredPreviewJob {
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
    cacheKey,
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

describeWithPostgres(
  "Singleflight lease arbitration (real PostgreSQL, own schema)",
  () => {
    let admin: PgPoolDatabase
    let database: PgPoolDatabase
    let on: PostgresPreviewQueue
    let off: PostgresPreviewQueue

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
      database = new PgPoolDatabase(
        readPostgresConfig({
          PEEPHOLE_DATABASE_URL: url.toString(),
          PEEPHOLE_DATABASE_POOL_SIZE: "8",
        }).pool,
      )
      await applyPostgresMigrations(database)
      on = new PostgresPreviewQueue(database, { singleflight: true })
      off = new PostgresPreviewQueue(database)
    })
    afterAll(async () => {
      await database?.close()
      if (admin) {
        await admin
          .query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`)
          .catch(() => undefined)
        await admin.close()
      }
    })
    beforeEach(async () => {
      await database.query("DELETE FROM peephole_preview_jobs")
    })

    /** A queued job with its queue row, as admission creates them; `age` backdates both the row's availability and creation. */
    async function queued(cacheKey: string, ageMs = 0): Promise<string> {
      const created = job(cacheKey)
      await new PostgresPreviewJobStore(database).createOrGet({
        requesterId: created.requesterId,
        idempotencyKey: `request-${created.id}`,
        requestFingerprint: `fingerprint-${created.id}`,
        job: created,
      })
      if (ageMs !== 0)
        await database.query(
          `UPDATE peephole_preview_queue
         SET available_at = now() - ($2::double precision * interval '1 millisecond'),
             created_at = now() - ($2::double precision * interval '1 millisecond')
         WHERE job_id = $1`,
          [created.id, ageMs],
        )
      return created.id
    }
    const state = async (id: string) =>
      (
        await database.query<{
          status: string
          attempts: number
          lease_owner: string | null
          singleflight_key: string | null
        }>(
          "SELECT status, attempts, lease_owner, singleflight_key FROM peephole_preview_queue WHERE job_id = $1",
          [id],
        )
      ).rows[0]
    const leasedCount = async (key: string) =>
      Number(
        (
          await database.query<{ n: string }>(
            "SELECT count(*)::text AS n FROM peephole_preview_queue WHERE status = 'leased' AND payload->>'cacheKey' = $1",
            [key],
          )
        ).rows[0]?.n,
      )
    const expire = (id: string) =>
      database.query(
        "UPDATE peephole_preview_queue SET lease_expires_at = now() - interval '1 minute' WHERE job_id = $1",
        [id],
      )
    /** What an older version, or a worker with the feature off, leaves: a leased row with no claim. */
    const legacyLease = (id: string, expired = false) =>
      database.query(
        `UPDATE peephole_preview_queue
       SET status = 'leased', lease_owner = 'legacy-worker', attempts = attempts + 1,
           lease_expires_at = now() + ($2::double precision * interval '1 millisecond')
       WHERE job_id = $1`,
        [id, expired ? -60_000 : 60_000],
      )
    const idOf = (lease: { job: { jobId: string } } | null) =>
      lease?.job.jobId ?? null

    it("concurrent leases of rows with one key give exactly one lease; other keys are not affected", async () => {
      for (let round = 0; round < 12; round += 1) {
        await database.query("DELETE FROM peephole_preview_jobs")
        const k1 = newKey()
        const k2 = newKey()
        await Promise.all([
          queued(k1),
          queued(k1),
          queued(k1),
          queued(k2),
          queued(k2),
        ])
        const results = await Promise.all(
          ["w1", "w2", "w3", "w4", "w5", "w6"].map((w) =>
            on.lease(w, new Date(), 60_000),
          ),
        )
        // never two live leases for one key, whatever the interleaving
        expect(await leasedCount(k1)).toBeLessThanOrEqual(1)
        expect(await leasedCount(k2)).toBeLessThanOrEqual(1)
        expect(results.filter((r) => r !== null).length).toBeLessThanOrEqual(2)
        // the losers of a race only look again: a later sequential look completes one lease per key
        await on.lease("w7", new Date(), 60_000)
        await on.lease("w8", new Date(), 60_000)
        expect(await leasedCount(k1)).toBe(1)
        expect(await leasedCount(k2)).toBe(1)
        // a third look finds nothing: every remaining row shares a key with a live lease
        expect(await on.lease("w9", new Date(), 60_000)).toBeNull()
      }
    })

    it("the lease records the claim; followers keep attempts 0 and stay queued; an acknowledge frees the key", async () => {
      const key = newKey()
      const leader = await queued(key, 3000)
      const follower = await queued(key, 2000)
      const lease = await on.lease("w1", new Date(), 60_000)
      expect(idOf(lease)).toBe(leader)
      expect(await state(leader)).toMatchObject({
        status: "leased",
        attempts: 1,
        singleflight_key: key,
      })
      for (let i = 0; i < 3; i += 1)
        expect(
          await on.lease(`w${String(i + 2)}`, new Date(), 60_000),
        ).toBeNull()
      expect(await state(follower)).toMatchObject({
        status: "queued",
        attempts: 0,
        lease_owner: null,
      })
      expect(await on.acknowledge(leader, "w1", 1)).toBe(true)
      const next = await on.lease("w2", new Date(), 60_000)
      expect(idOf(next)).toBe(follower)
      expect(next?.attempts).toBe(1)
      expect(typeof next?.queueWaitMs).toBe("number")
    })

    it("an expired leader is recovered first and never overtaken, even by a follower that became available earlier", async () => {
      const key = newKey()
      const lead = await queued(key, 1000)
      expect(idOf(await on.lease("w1", new Date(), 60_000))).toBe(lead)
      const fol = await queued(key, 9000) // available earlier than the leader
      await expire(lead)
      const recovered = await on.lease("w2", new Date(), 60_000)
      expect(idOf(recovered)).toBe(lead)
      expect(recovered?.attempts).toBe(2)
      expect(await state(lead)).toMatchObject({
        status: "leased",
        lease_owner: "w2",
        singleflight_key: key,
      })
      expect(await state(fol)).toMatchObject({ status: "queued", attempts: 0 })
    })

    it("while an expired leader is not recovered yet, no follower can lease (and none can with a skewed worker clock)", async () => {
      const key = newKey()
      const lead = await queued(key, 2000)
      await on.lease("w1", new Date(), 60_000)
      const fol = await queued(key, 1000)
      await expire(lead)
      // the only candidate is the expired leader; a worker whose clock is two hours ahead still cannot lease the follower
      const skewed = await on.lease(
        "w-skewed",
        new Date(Date.now() + 2 * 3_600_000),
        60_000,
      )
      expect(idOf(skewed)).toBe(lead)
      expect(await state(fol)).toMatchObject({ status: "queued", attempts: 0 })
    })

    it("a live leader is not freed by a worker whose clock is far ahead: the follower stays queued", async () => {
      const key = newKey()
      const lead = await queued(key, 2000)
      await on.lease("w1", new Date(), 60_000)
      const fol = await queued(key, 1000)
      // lease_now = the later of the worker's time and the database clock: the leader's lease looks expired to it,
      // so the leader row itself may be re-leased (existing behaviour), but the follower never is
      const skewed = await on.lease(
        "w-skewed",
        new Date(Date.now() + 2 * 3_600_000),
        60_000,
      )
      if (skewed) expect(idOf(skewed)).toBe(lead)
      expect(await state(fol)).toMatchObject({ status: "queued", attempts: 0 })
    })

    it("cancel and release free the key; a cancelled follower is never leased", async () => {
      const key = newKey()
      const lead = await queued(key, 3000)
      const a = await queued(key, 2000)
      const b = await queued(key, 1000)
      await on.lease("w1", new Date(), 60_000)
      await on.cancel(a) // follower cancelled
      expect(await on.lease("w2", new Date(), 60_000)).toBeNull()
      await on.cancel(lead) // leader cancelled: its key is free, the cancelled follower is skipped
      expect(idOf(await on.lease("w2", new Date(), 60_000))).toBe(b)
      expect(await on.release(b, "w2", new Date(), 1)).toBe(true)
      expect(idOf(await on.lease("w3", new Date(), 60_000))).toBe(b)
      expect((await state(a))?.status).toBe("cancelled")
    })

    it("a different key is never blocked, even when the blocked row is older", async () => {
      const k1 = newKey()
      const k2 = newKey()
      const lead = await queued(k1, 5000)
      await on.lease("w1", new Date(), 60_000)
      const blockedOlder = await queued(k1, 4000)
      const other = await queued(k2, 1000)
      const lease = await on.lease("w2", new Date(), 60_000)
      expect(idOf(lease)).toBe(other)
      expect(await state(blockedOlder)).toMatchObject({
        status: "queued",
        attempts: 0,
      })
      expect(await state(lead)).toMatchObject({ status: "leased" })
    })

    it("two expired legacy rows with one key are recovered one after the other: they cannot block each other forever", async () => {
      const key = newKey()
      const one = await queued(key, 3000)
      const two = await queued(key, 2000)
      await legacyLease(one, true)
      await legacyLease(two, true)
      const first = await on.lease("w1", new Date(), 60_000)
      expect(idOf(first)).toBe(one)
      expect(await state(one)).toMatchObject({ singleflight_key: key })
      expect(await on.lease("w2", new Date(), 60_000)).toBeNull() // the second waits for the first
      await on.acknowledge(one, "w1", first?.attempts ?? 0)
      expect(idOf(await on.lease("w2", new Date(), 60_000))).toBe(two)
    })

    it("a live leased row left by an older version blocks a queued follower (no claim on it)", async () => {
      const key = newKey()
      const legacy = await queued(key, 3000)
      await legacyLease(legacy)
      const follower = await queued(key, 1000)
      expect(await on.lease("w1", new Date(), 60_000)).toBeNull()
      expect(await state(follower)).toMatchObject({
        status: "queued",
        attempts: 0,
      })
      expect((await state(legacy))?.singleflight_key).toBeNull()
    })

    it("off: exactly the behaviour before the feature: siblings lease together and no claim is ever written", async () => {
      const key = newKey()
      await queued(key, 3000)
      await queued(key, 2000)
      const a = await off.lease("w1", new Date(), 60_000)
      const b = await off.lease("w2", new Date(), 60_000)
      expect(a).not.toBeNull()
      expect(b).not.toBeNull()
      expect(await leasedCount(key)).toBe(2)
      const rows = await database.query<{ singleflight_key: string | null }>(
        "SELECT singleflight_key FROM peephole_preview_queue",
      )
      expect(rows.rows.every((r) => r.singleflight_key === null)).toBe(true)
    })

    it("mixed settings: a worker with the feature off neither honours nor clears a claim, and the feature-on workers still see its lease", async () => {
      const key = newKey()
      const lead = await queued(key, 3000)
      await on.lease("w-on", new Date(), 60_000)
      const fol = await queued(key, 2000)
      // an OFF worker is free to lease the follower: that is the documented lack of a guarantee with mixed settings
      const byOff = await off.lease("w-off", new Date(), 60_000)
      expect(idOf(byOff)).toBe(fol)
      expect((await state(fol))?.singleflight_key).toBeNull()
      // an ON worker does not add a third one while either is leased
      const third = await queued(key, 1000)
      expect(await on.lease("w-on2", new Date(), 60_000)).toBeNull()
      expect(await state(third)).toMatchObject({
        status: "queued",
        attempts: 0,
      })
      // an OFF worker recovering the claimed, expired leader keeps the claim (it does not write the column)
      await expire(lead)
      const recovered = await off.lease("w-off2", new Date(), 60_000)
      expect(idOf(recovered)).toBe(lead)
      expect((await state(lead))?.singleflight_key).toBe(key)
      // switching back on does not corrupt anything
      await on.acknowledge(lead, "w-off2", 2)
      await on.acknowledge(fol, "w-off", 1)
      expect(idOf(await on.lease("w-on3", new Date(), 60_000))).toBe(third)
    })

    it("switching ON -> OFF after claimed jobs were released or cancelled: no claim survives, and the OFF workers lease the same key together without any unique violation", async () => {
      for (const how of ["release", "cancel"] as const) {
        await database.query("DELETE FROM peephole_preview_jobs")
        const key = newKey()
        const first = await queued(key, 3000)
        const second = await queued(key, 2000)
        // ON: each is leased as the leader in turn (claimed), then given up
        const l1 = await on.lease("w-on-1", new Date(), 60_000)
        expect(idOf(l1)).toBe(first)
        expect((await state(first))?.singleflight_key).toBe(key)
        if (how === "release")
          expect(await on.release(first, "w-on-1", new Date(), 1)).toBe(true)
        else await on.cancel(first)
        expect((await state(first))?.singleflight_key).toBeNull()
        const l2 = await on.lease("w-on-2", new Date(), 60_000)
        expect(idOf(l2)).toBe(second) // the first was given up just now: the second, available earlier, is the oldest runnable row
        const second2 = second
        if (how === "release")
          expect(await on.release(second2, "w-on-2", new Date(), 1)).toBe(true)
        else await on.cancel(second2)
        expect((await state(second2))?.singleflight_key).toBeNull()
        if (how === "cancel") continue // nothing left to lease: the cancelled rows are final
        // OFF: both released rows are leased at the same moment by two workers
        const [a, b] = await Promise.all([
          off.lease("w-off-1", new Date(), 60_000),
          off.lease("w-off-2", new Date(), 60_000),
        ])
        expect([idOf(a), idOf(b)].sort()).toEqual([first, second].sort())
        expect(await leasedCount(key)).toBe(2)
        const claims = await database.query<{
          singleflight_key: string | null
        }>("SELECT singleflight_key FROM peephole_preview_queue")
        expect(claims.rows.every((r) => r.singleflight_key === null)).toBe(true)
      }
    })

    it("a claimed expired leader recovered by an OFF worker keeps exactly its own claim; when it is given up the claim is gone and ON workers proceed", async () => {
      const key = newKey()
      const lead = await queued(key, 3000)
      const fol = await queued(key, 2000)
      await on.lease("w-on", new Date(), 60_000)
      await expire(lead)
      const recovered = await off.lease("w-off", new Date(), 60_000)
      expect(idOf(recovered)).toBe(lead)
      expect((await state(lead))?.singleflight_key).toBe(key)
      expect(await on.lease("w-on-2", new Date(), 60_000)).toBeNull() // still held, follower waits
      expect(await off.release(lead, "w-off", new Date(), 2)).toBe(true)
      expect((await state(lead))?.singleflight_key).toBeNull()
      // the key is free again: the oldest runnable row leads, the released leader waits behind it
      expect(idOf(await on.lease("w-on-3", new Date(), 60_000))).toBe(fol) // the follower became available earlier than the release
      expect(await state(lead)).toMatchObject({ status: "queued", attempts: 2 })
      expect(await on.lease("w-on-4", new Date(), 60_000)).toBeNull()
    })

    it("a payload without a well-formed cache key is never held back and never claims", async () => {
      for (const bad of ["not-a-key", "A".repeat(64), "a".repeat(63)]) {
        await database.query("DELETE FROM peephole_preview_jobs")
        const a = await queued(newKey(), 3000)
        const b = await queued(newKey(), 2000)
        for (const id of [a, b])
          await database.query(
            "UPDATE peephole_preview_queue SET payload = jsonb_set(payload, '{cacheKey}', to_jsonb($2::text)) WHERE job_id = $1",
            [id, bad],
          )
        const l1 = await on.lease("w1", new Date(), 60_000)
        const l2 = await on.lease("w2", new Date(), 60_000)
        expect([idOf(l1), idOf(l2)].sort()).toEqual([a, b].sort())
        expect((await state(a))?.singleflight_key).toBeNull()
        expect((await state(b))?.singleflight_key).toBeNull()
      }
      await database.query("DELETE FROM peephole_preview_jobs")
      const noKey = await queued(newKey())
      await database.query(
        "UPDATE peephole_preview_queue SET payload = payload - 'cacheKey' WHERE job_id = $1",
        [noKey],
      )
      expect(idOf(await on.lease("w1", new Date(), 60_000))).toBe(noKey)
    })

    it("the abandon and retry counters are untouched by waiting: a follower that waits through several leaders has attempts 0", async () => {
      const key = newKey()
      const ids: string[] = []
      for (let i = 0; i < 4; i += 1) ids.push(await queued(key, (4 - i) * 1000))
      for (let i = 0; i < 3; i += 1) {
        const lease = await on.lease(`w${String(i)}`, new Date(), 60_000)
        expect(idOf(lease)).toBe(ids[i])
        expect(await on.lease("other", new Date(), 60_000)).toBeNull()
        expect((await state(ids[3] as string))?.attempts).toBe(0)
        await on.acknowledge(ids[i] as string, `w${String(i)}`, 1)
      }
      const last = await on.lease("w-last", new Date(), 60_000)
      expect(idOf(last)).toBe(ids[3])
      expect(last?.attempts).toBe(1)
    })
  },
)
