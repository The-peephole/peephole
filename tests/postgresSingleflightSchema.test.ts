import { randomBytes, randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { readPostgresConfig } from "../services/preview-api/postgres/config"
import { PgPoolDatabase } from "../services/preview-api/postgres/database"
import { PostgresPreviewJobStore } from "../services/preview-api/postgres/jobStore"
import { applyPostgresMigrations } from "../services/preview-api/postgres/migrate"
import {
  SINGLEFLIGHT_CLAIM_INDEX,
  isSingleflightClaimConflict,
} from "../services/preview-api/postgres/singleflight"
import type { StoredPreviewJob } from "../services/preview-api/ports"

const connectionString = process.env.PEEPHOLE_POSTGRES_TEST_URL
const describeWithPostgres = connectionString ? describe : describe.skip

const newKey = () => randomBytes(32).toString("hex")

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
  "queue singleflight claim: schema contract (real PostgreSQL)",
  () => {
    let database: PgPoolDatabase
    const jobIds: string[] = []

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
      for (const id of jobIds)
        await database
          .query("DELETE FROM peephole_preview_jobs WHERE id = $1", [id])
          .catch(() => undefined)
      await database.close()
    })

    /** A queued job and its queue row (created exactly as admission does), with the given payload cache key. */
    async function queued(cacheKey: string): Promise<string> {
      const store = new PostgresPreviewJobStore(database)
      const created = job(cacheKey)
      jobIds.push(created.id)
      await store.createOrGet({
        requesterId: created.requesterId,
        idempotencyKey: `request-${created.id}`,
        requestFingerprint: `fingerprint-${created.id}`,
        job: created,
      })
      return created.id
    }
    const lease = (
      id: string,
      options: { expired?: boolean; claim?: string | null } = {},
    ) =>
      database.query(
        `UPDATE peephole_preview_queue
       SET status = 'leased', lease_owner = 'test-worker', attempts = attempts + 1,
           lease_expires_at = now() + ($2::double precision * interval '1 millisecond'),
           singleflight_key = $3
       WHERE job_id = $1`,
        [id, options.expired ? -60_000 : 60_000, options.claim ?? null],
      )
    const setStatus = (id: string, status: "queued" | "cancelled") =>
      database.query(
        "UPDATE peephole_preview_queue SET status = $2, lease_owner = NULL, lease_expires_at = NULL WHERE job_id = $1",
        [id, status],
      )
    const expire = (id: string) =>
      database.query(
        "UPDATE peephole_preview_queue SET lease_expires_at = now() - interval '1 minute' WHERE job_id = $1",
        [id],
      )
    /** What an older version, or a worker with the feature off, does: it leases and never writes the claim. */
    const legacyLease = (id: string) =>
      database.query(
        "UPDATE peephole_preview_queue SET status = 'leased', lease_owner = 'legacy-worker', attempts = attempts + 1, lease_expires_at = now() + interval '1 minute' WHERE job_id = $1",
        [id],
      )
    const conflictOf = async (operation: Promise<unknown>) =>
      operation.then(
        () => null,
        (error: unknown) => error,
      )

    it("the migration is idempotent: running it again is a no-op", async () => {
      await expect(applyPostgresMigrations(database)).resolves.toBeUndefined()
      await expect(applyPostgresMigrations(database)).resolves.toBeUndefined()
    })

    it("the column, the shape check and the partial unique index exist as specified", async () => {
      const column = await database.query<{
        data_type: string
        is_nullable: string
      }>(
        `SELECT data_type, is_nullable FROM information_schema.columns
       WHERE table_name = 'peephole_preview_queue' AND column_name = 'singleflight_key'`,
      )
      expect(column.rows[0]).toEqual({ data_type: "text", is_nullable: "YES" })
      const index = await database.query<{ indexdef: string }>(
        "SELECT indexdef FROM pg_indexes WHERE indexname = $1",
        [SINGLEFLIGHT_CLAIM_INDEX],
      )
      const def = index.rows[0]?.indexdef ?? ""
      expect(def).toContain("UNIQUE INDEX")
      expect(def).toContain("(singleflight_key)")
      expect(def).toContain("singleflight_key IS NOT NULL")
      expect(def).toContain("status = 'leased'")
    })

    it("a row that was never claimed is unconstrained: existing duplicate leased rows stay valid and the migration still succeeds", async () => {
      const key = newKey()
      const first = await queued(key)
      const second = await queued(key)
      // two leased rows for one key, as an older version can produce: no claim on either
      await lease(first)
      await lease(second, { expired: true })
      await expect(applyPostgresMigrations(database)).resolves.toBeUndefined()
      const rows = await database.query<{
        status: string
        singleflight_key: string | null
      }>(
        "SELECT status, singleflight_key FROM peephole_preview_queue WHERE job_id = ANY($1) ORDER BY job_id",
        [[first, second]],
      )
      expect(rows.rows.map((r) => r.status)).toEqual(["leased", "leased"])
      expect(rows.rows.every((r) => r.singleflight_key === null)).toBe(true)
    })

    it("two leased rows cannot claim the same key, expired or not; the conflict is identified by the index name", async () => {
      const key = newKey()
      const a = await queued(key)
      const b = await queued(key)
      await lease(a, { claim: key })
      const error = await conflictOf(lease(b, { claim: key }))
      expect(isSingleflightClaimConflict(error)).toBe(true)
      // an expired lease still holds the claim: nobody may overtake a leader that has not been recovered
      await database.query(
        "UPDATE peephole_preview_queue SET lease_expires_at = now() - interval '1 minute' WHERE job_id = $1",
        [a],
      )
      expect(
        isSingleflightClaimConflict(await conflictOf(lease(b, { claim: key }))),
      ).toBe(true)
    })

    it("a claim is released by leaving the leased state (release, cancel) and is independent per key", async () => {
      const key = newKey()
      const a = await queued(key)
      const b = await queued(key)
      await lease(a, { claim: key })
      await setStatus(a, "queued") // release
      await expect(lease(b, { claim: key })).resolves.toBeDefined()
      await setStatus(b, "cancelled")
      await expect(lease(a, { claim: key })).resolves.toBeDefined()
      // another key is never affected
      const other = await queued(newKey())
      const otherKey = newKey()
      await expect(lease(other, { claim: otherKey })).resolves.toBeDefined()
    })

    it("a stale claim left on a row that is no longer leased constrains nobody", async () => {
      const key = newKey()
      const a = await queued(key)
      const b = await queued(key)
      await database.query(
        "UPDATE peephole_preview_queue SET singleflight_key = $2 WHERE job_id = $1",
        [a, key],
      ) // queued row with a leftover claim
      await expect(lease(b, { claim: key })).resolves.toBeDefined()
    })

    it("the same job row can be leased again with its claim kept (recovery of an expired leader)", async () => {
      const key = newKey()
      const a = await queued(key)
      await lease(a, { claim: key, expired: true })
      await expect(lease(a, { claim: key })).resolves.toBeDefined()
    })

    describe("the claim lives exactly as long as the lease (trigger)", () => {
      const claimOf = async (id: string) =>
        (
          await database.query<{ singleflight_key: string | null }>(
            "SELECT singleflight_key FROM peephole_preview_queue WHERE job_id = $1",
            [id],
          )
        ).rows[0]?.singleflight_key

      it("leaving the leased state by any UPDATE of the status clears the claim: release and cancel, whoever writes them (an older version, the feature off)", async () => {
        for (const next of ["queued", "cancelled"] as const) {
          const key = newKey()
          const id = await queued(key)
          await lease(id, { claim: key })
          expect(await claimOf(id)).toBe(key)
          // exactly what the unchanged release and cancel statements do: they do not mention the claim at all
          await database.query(
            "UPDATE peephole_preview_queue SET status = $2, lease_owner = NULL, lease_expires_at = NULL, updated_at = now() WHERE job_id = $1",
            [id, next],
          )
          expect(await claimOf(id)).toBeNull()
        }
      })

      it("a recovery (leased to leased) keeps the claim, an expired lease or not, and a renewal does not touch it", async () => {
        const key = newKey()
        const id = await queued(key)
        await lease(id, { claim: key })
        await database.query(
          "UPDATE peephole_preview_queue SET lease_expires_at = now() + interval '5 minutes' WHERE job_id = $1",
          [id],
        ) // renew
        expect(await claimOf(id)).toBe(key)
        await expire(id)
        await database.query(
          "UPDATE peephole_preview_queue SET status = 'leased', lease_owner = 'legacy-recoverer', attempts = attempts + 1, lease_expires_at = now() + interval '1 minute' WHERE job_id = $1",
          [id],
        ) // an older version or a worker with the feature off recovers the expired row
        expect(await claimOf(id)).toBe(key)
      })

      it("released after an ON lease, then leased again by workers that do not write the claim: no stale claim, no spurious unique violation", async () => {
        const key = newKey()
        const first = await queued(key)
        const second = await queued(key)
        await lease(first, { claim: key })
        await setStatus(first, "queued")
        await lease(second, { claim: key })
        await setStatus(second, "queued")
        // both rows are queued with no claim left; an OFF worker leases both at once
        expect(await claimOf(first)).toBeNull()
        expect(await claimOf(second)).toBeNull()
        await expect(legacyLease(first)).resolves.toBeDefined()
        await expect(legacyLease(second)).resolves.toBeDefined()
        expect(await claimOf(first)).toBeNull()
      })

      it("an acknowledged (deleted) row frees the key", async () => {
        const key = newKey()
        const a = await queued(key)
        const b = await queued(key)
        await lease(a, { claim: key })
        await database.query(
          "DELETE FROM peephole_preview_queue WHERE job_id = $1",
          [a],
        )
        await expect(lease(b, { claim: key })).resolves.toBeDefined()
      })

      it("the trigger and its function exist once, and re-running the migration does not duplicate or break them", async () => {
        await applyPostgresMigrations(database)
        const triggers = await database.query<{ n: string }>(
          "SELECT count(*)::text AS n FROM pg_trigger WHERE tgname = 'peephole_preview_queue_release_claim' AND tgrelid = 'peephole_preview_queue'::regclass",
        )
        expect(triggers.rows[0]?.n).toBe("1")
        // several processes starting together all run the migration: none of them fails
        await expect(
          Promise.all(
            [1, 2, 3, 4].map(() => applyPostgresMigrations(database)),
          ),
        ).resolves.toBeDefined()
      })
    })

    it("a claim of the wrong shape is rejected by the database", async () => {
      const a = await queued(newKey())
      for (const bad of [
        "",
        "ABC",
        "a".repeat(63),
        "A".repeat(64),
        `${"a".repeat(63)}g`,
      ]) {
        const error = (await conflictOf(lease(a, { claim: bad }))) as {
          code?: string
        } | null
        expect(error?.code, bad).toBe("23514")
      }
    })
  },
)
