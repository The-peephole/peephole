import { randomUUID } from "node:crypto"
import { Pool } from "pg"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import {
  createCollectorRunner,
  eraseCollector,
} from "../services/observability/collector"
import { collectorMetricDefinitions } from "../services/observability/collectorMetrics"
import { createMetricsRegistry } from "../services/observability/metricsRegistry"
import {
  SHARED_STATE_STATEMENTS,
  createSharedStateCollector,
  readSharedState,
  sharedStateGauges,
} from "../services/observability/sharedStateCollector"
import { readPostgresConfig } from "../services/preview-api/postgres/config"
import { PgPoolDatabase } from "../services/preview-api/postgres/database"
import { applyPostgresMigrations } from "../services/preview-api/postgres/migrate"

const connectionString = process.env.PEEPHOLE_POSTGRES_TEST_URL
const describeWithPostgres = connectionString ? describe : describe.skip

const T = (seconds: number) => `now() + interval '${String(seconds)} seconds'`

describeWithPostgres("shared-state collector against PostgreSQL", () => {
  let database: PgPoolDatabase
  const ids: string[] = []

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
    await database?.close()
  })

  /**
   * The test schema is disposable but other suites share it: start from empty
   * queue, job and cache tables (the collector counts whole tables).
   */
  beforeEach(async () => {
    await database.query("DELETE FROM peephole_fullstack_queue")
    await database.query("DELETE FROM peephole_fullstack_previews")
    await database.query("DELETE FROM peephole_preview_queue")
    await database.query("DELETE FROM peephole_preview_jobs")
    await database.query("DELETE FROM peephole_preview_artifacts")
    ids.length = 0
  })

  async function job(
    status: string,
    requester: string,
    cacheKey: string,
  ): Promise<string> {
    const id = `j-${randomUUID()}`
    ids.push(id)
    await database.query(
      `INSERT INTO peephole_preview_jobs (
         id, requester_id, idempotency_key, request_fingerprint, repository, plan,
         cache_key, cache_status, status, created_at, updated_at, expires_at
       ) VALUES ($1, $2, $3, 'f', '{}'::jsonb, '{}'::jsonb, $4, 'miss', $5,
         now(), now(), now() + interval '1 hour')`,
      [id, requester, `k-${id}`, cacheKey, status],
    )
    return id
  }
  async function queueRow(
    jobId: string,
    status: "queued" | "leased" | "cancelled",
    availableAtSql: string,
    leaseExpiresSql: string | null,
  ) {
    await database.query(
      `INSERT INTO peephole_preview_queue (
         job_id, payload, status, available_at, lease_owner, lease_expires_at,
         attempts, created_at, updated_at
       ) VALUES ($1, '{}'::jsonb, $2, ${availableAtSql},
         ${leaseExpiresSql ? "'w'" : "NULL"}, ${leaseExpiresSql ?? "NULL"},
         0, now(), now())`,
      [jobId, status],
    )
  }
  const gauge = (
    gauges: ReturnType<typeof sharedStateGauges>,
    name: string,
    labels?: Record<string, string>,
  ) =>
    gauges.find(
      (g) =>
        g.name === name &&
        (!labels ||
          Object.entries(labels).every(([k, v]) => g.labels?.[k] === v)),
    )?.value

  it("an empty database is a real zero in every series", async () => {
    const gauges = sharedStateGauges(await readSharedState(database))
    expect(gauges).toHaveLength(20)
    for (const g of gauges) expect(g.value).toBe(0)
  })

  it("counts queue rows by state on the database clock: runnable, delayed, leased, expired, cancelled ignored", async () => {
    const a = await job("queued", "u1", "k-a")
    const b = await job("queued", "u1", "k-b")
    const c = await job("queued", "u2", "k-c")
    const d = await job("building", "u2", "k-d")
    const e = await job("building", "u3", "k-e")
    const f = await job("cancelled", "u3", "k-f")
    await queueRow(a, "queued", T(-30), null) // runnable, waiting 30 s
    await queueRow(b, "queued", T(-5), null) // runnable, waiting 5 s
    await queueRow(c, "queued", T(600), null) // delayed (a released retry): not runnable yet
    await queueRow(d, "leased", T(-100), T(120)) // leased, lease valid
    await queueRow(e, "leased", T(-100), T(-20)) // lease expired 20 s ago: runnable again
    await queueRow(f, "cancelled", T(-1000), null) // never counted
    const gauges = sharedStateGauges(await readSharedState(database))
    expect(
      gauge(gauges, "peephole_shared_queue_depth", {
        family: "static",
        state: "queued",
      }),
    ).toBe(2)
    expect(
      gauge(gauges, "peephole_shared_queue_depth", {
        family: "static",
        state: "delayed",
      }),
    ).toBe(1)
    expect(
      gauge(gauges, "peephole_shared_queue_depth", {
        family: "static",
        state: "leased",
      }),
    ).toBe(1)
    expect(
      gauge(gauges, "peephole_shared_queue_expired_leases", {
        family: "static",
      }),
    ).toBe(1)
    // the longest-waiting runnable row is the 30 s one (the expired lease waited 20 s)
    const age =
      gauge(gauges, "peephole_shared_queue_oldest_available_age_seconds", {
        family: "static",
      }) ?? -1
    expect(age).toBeGreaterThanOrEqual(30)
    expect(age).toBeLessThan(40)
    expect(
      gauge(gauges, "peephole_shared_queue_depth", {
        family: "fullstack",
        state: "queued",
      }),
    ).toBe(0)
  })

  it("an expired lease alone is the oldest runnable work, measured from the lease expiry", async () => {
    const e = await job("building", "u3", "k-e")
    await queueRow(e, "leased", T(-100), T(-45))
    const gauges = sharedStateGauges(await readSharedState(database))
    const age =
      gauge(gauges, "peephole_shared_queue_oldest_available_age_seconds", {
        family: "static",
      }) ?? -1
    expect(age).toBeGreaterThanOrEqual(45)
    expect(age).toBeLessThan(55)
  })

  it("a queue with only delayed rows has no waiting work: age 0, not the delay", async () => {
    const c = await job("queued", "u2", "k-c")
    await queueRow(c, "queued", T(600), null)
    const gauges = sharedStateGauges(await readSharedState(database))
    expect(
      gauge(gauges, "peephole_shared_queue_oldest_available_age_seconds", {
        family: "static",
      }),
    ).toBe(0)
    expect(
      gauge(gauges, "peephole_shared_queue_depth", {
        family: "static",
        state: "delayed",
      }),
    ).toBe(1)
  })

  it("the full-stack queue is read separately", async () => {
    const id = `fs-${randomUUID()}`
    await database.query(
      `INSERT INTO peephole_fullstack_previews (
         id, requester_id, idempotency_key, request_fingerprint, repository,
         frontend_source_root, backend_source_root, status, created_at, updated_at, expires_at
       ) VALUES ($1, 'u9', $2, 'f', '{}'::jsonb, '.', '.', 'queued', now(), now(), now() + interval '1 hour')`,
      [id, `k-${id}`],
    )
    await database.query(
      `INSERT INTO peephole_fullstack_queue (
         preview_id, payload, status, available_at, attempts, created_at, updated_at
       ) VALUES ($1, '{}'::jsonb, 'queued', ${T(-12)}, 0, now(), now())`,
      [id],
    )
    const gauges = sharedStateGauges(await readSharedState(database))
    expect(
      gauge(gauges, "peephole_shared_queue_depth", {
        family: "fullstack",
        state: "queued",
      }),
    ).toBe(1)
    expect(
      gauge(gauges, "peephole_shared_queue_depth", {
        family: "static",
        state: "queued",
      }),
    ).toBe(0)
    const age =
      gauge(gauges, "peephole_shared_queue_oldest_available_age_seconds", {
        family: "fullstack",
      }) ?? -1
    expect(age).toBeGreaterThanOrEqual(12)
    expect(age).toBeLessThan(22)
  })

  it("counts active jobs by status, duplicate in-flight work by cache key, and the per-requester maximum, without exposing any id", async () => {
    await job("queued", "u1", "same")
    await job("building", "u2", "same") // duplicate of the first (same cache key, other requester)
    await job("installing", "u3", "same") // a third on the same key
    await job("fetching", "u1", "other") // u1 now has 2 active
    await job("queued", "u4", "solo")
    await job("ready", "u1", "same") // terminal: not active, not a duplicate
    await job("failed", "u1", "same")
    await job("cancelled", "u5", "same")
    const gauges = sharedStateGauges(await readSharedState(database))
    expect(
      gauge(gauges, "peephole_shared_preview_jobs_active", {
        status: "queued",
      }),
    ).toBe(2)
    expect(
      gauge(gauges, "peephole_shared_preview_jobs_active", {
        status: "building",
      }),
    ).toBe(1)
    expect(
      gauge(gauges, "peephole_shared_preview_jobs_active", {
        status: "installing",
      }),
    ).toBe(1)
    expect(
      gauge(gauges, "peephole_shared_preview_jobs_active", {
        status: "fetching",
      }),
    ).toBe(1)
    expect(
      gauge(gauges, "peephole_shared_preview_jobs_active", {
        status: "publishing",
      }),
    ).toBe(0)
    expect(gauge(gauges, "peephole_shared_inflight_duplicate_jobs")).toBe(2) // 3 jobs on "same" -> 2 surplus
    expect(gauge(gauges, "peephole_shared_inflight_duplicate_keys")).toBe(1)
    expect(gauge(gauges, "peephole_shared_max_active_jobs_per_requester")).toBe(
      2,
    )
    expect(JSON.stringify(gauges.map((g) => [g.labels, g.value]))).not.toMatch(
      /u1|u2|same|other|solo/,
    )
  })

  it("counts live and expired-but-unpurged artifact cache rows apart", async () => {
    await database.query(
      `INSERT INTO peephole_preview_artifacts (cache_key, artifact_id, expires_at) VALUES
        ('c1', 'a1', ${T(3600)}), ('c2', 'a2', ${T(3600)}), ('c3', 'a3', ${T(-60)})`,
    )
    const gauges = sharedStateGauges(await readSharedState(database))
    expect(gauge(gauges, "peephole_shared_artifact_cache_entries")).toBe(2)
    expect(
      gauge(gauges, "peephole_shared_artifact_cache_expired_unpurged"),
    ).toBe(1)
  })

  it("is a consistent snapshot in one read-only transaction: a write inside it is refused", async () => {
    const attempts = await database.transaction(async (client) => {
      for (const statement of SHARED_STATE_STATEMENTS.setup)
        await client.query(statement)
      return client
        .query(
          "INSERT INTO peephole_preview_artifacts (cache_key, artifact_id, expires_at) VALUES ('w', 'w', now())",
        )
        .then(
          () => "written",
          (error: Error) => error.message,
        )
    })
    expect(attempts).toMatch(/read-only transaction/i)
    const count = await database.query<{ n: string }>(
      "SELECT count(*) AS n FROM peephole_preview_artifacts",
    )
    expect(count.rows[0]?.n).toBe("0")
  })

  it("the statement timeout cancels a slow statement and the connection returns to the pool clean", async () => {
    const pool = new Pool({
      ...readPostgresConfig({
        PEEPHOLE_DATABASE_URL: connectionString,
        PEEPHOLE_DATABASE_POOL_SIZE: "1",
      }).pool,
    })
    const one = new PgPoolDatabase({
      ...readPostgresConfig({
        PEEPHOLE_DATABASE_URL: connectionString,
        PEEPHOLE_DATABASE_POOL_SIZE: "1",
      }).pool,
    })
    try {
      const begun = Date.now()
      await expect(
        one.transaction(async (client) => {
          await client.query("SET TRANSACTION READ ONLY")
          await client.query("SET LOCAL statement_timeout = 150")
          await client.query("SELECT pg_sleep(5)")
        }),
      ).rejects.toThrow(/statement timeout/i)
      expect(Date.now() - begun).toBeLessThan(3_000)
      // the single pooled connection is usable again at once, and the timeout did not outlive its transaction
      const after = await one.query<{ t: string }>("SHOW statement_timeout")
      expect(after.rows[0]?.t).not.toBe("150ms")
      const idle = await pool.query<{ n: string }>(
        "SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction'",
      )
      expect(Number(idle.rows[0]?.n)).toBe(0)
    } finally {
      await one.close()
      await pool.end()
    }
  })

  it("a pool with no free connection fails the read quickly instead of waiting forever, and recovers", async () => {
    const config = readPostgresConfig({
      PEEPHOLE_DATABASE_URL: connectionString,
      PEEPHOLE_DATABASE_POOL_SIZE: "1",
    }).pool
    const tight = new PgPoolDatabase({
      ...config,
      connectionTimeoutMillis: 200,
    })
    try {
      let release: (() => void) | undefined
      const holder = tight.transaction(
        () => new Promise<void>((resolve) => void (release = resolve)),
      )
      await new Promise((resolve) => setTimeout(resolve, 100))
      const begun = Date.now()
      await expect(readSharedState(tight)).rejects.toThrow()
      expect(Date.now() - begun).toBeLessThan(2_000)
      release?.()
      await holder
      expect(sharedStateGauges(await readSharedState(tight))).toHaveLength(20)
    } finally {
      await tight.close()
    }
  })

  it("through the runner: a healthy database is committed with its freshness", async () => {
    const registry = createMetricsRegistry(collectorMetricDefinitions())
    const runner = createCollectorRunner({
      registry,
      collectors: [
        eraseCollector(
          createSharedStateCollector(database, {
            intervalMs: 200,
            timeoutMs: 150,
          }),
        ),
      ],
    })
    runner.start()
    await new Promise((resolve) => setTimeout(resolve, 400))
    await runner.stop()
    const value = (name: string) =>
      registry.snapshot().families.find((f) => f.name === name)?.samples[0]
        ?.value
    expect(value("peephole_collector_last_run_ok")).toBe(1)
    expect(value("peephole_shared_artifact_cache_entries")).toBe(0)
  })
})
