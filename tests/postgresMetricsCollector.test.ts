import { randomUUID } from "node:crypto"
import net from "node:net"
import { Pool } from "pg"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import {
  createCollectorRunner,
  eraseCollector,
} from "../services/observability/collector"
import { collectorMetricDefinitions } from "../services/observability/collectorMetrics"
import { createMetricsRegistry } from "../services/observability/metricsRegistry"
import {
  SHARED_APPLICATION_NAME,
  SHARED_STATE_STATEMENTS,
  createSharedStateCollector,
  readSharedState,
  sharedStateGauges,
} from "../services/observability/sharedStateCollector"
import { readPostgresConfig } from "../services/preview-api/postgres/config"
import {
  PgPoolDatabase,
  type SqlExecutor,
} from "../services/preview-api/postgres/database"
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
    expect(gauges).toHaveLength(23)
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

  it("Singleflight gauges: executing duplicates ignore queued followers; blocked rows need a leased sibling and the feature on", async () => {
    const K = "a".repeat(64)
    const OTHER = "b".repeat(64)
    const put = async (
      status: string,
      cacheKey: string,
      queue: {
        state: "queued" | "leased"
        availableAt: string
        leaseExpires?: string
      } | null,
    ) => {
      const id = await job(status, "u-" + randomUUID(), cacheKey)
      if (queue)
        await database.query(
          `INSERT INTO peephole_preview_queue (
             job_id, payload, status, available_at, lease_owner, lease_expires_at,
             attempts, created_at, updated_at
           ) VALUES ($1, jsonb_build_object('cacheKey', $2::text), $3, ${queue.availableAt},
             ${queue.leaseExpires ? "'w'" : "NULL"}, ${queue.leaseExpires ?? "NULL"},
             0, now(), now())`,
          [id, cacheKey, queue.state],
        )
      return id
    }
    // a live leader and three followers of K; one delayed follower; a follower of another key
    await put("building", K, {
      state: "leased",
      availableAt: "now()",
      leaseExpires: T(60),
    })
    await put("queued", K, { state: "queued", availableAt: "now()" })
    await put("queued", K, { state: "queued", availableAt: T(-5) })
    await put("queued", K, { state: "queued", availableAt: T(30) }) // delayed: not runnable
    await put("queued", OTHER, { state: "queued", availableAt: "now()" }) // no leased sibling
    const on = sharedStateGauges(
      await readSharedState(database, undefined, undefined, true),
    )
    expect(gauge(on, "peephole_shared_queue_blocked_same_key")).toBe(2)
    expect(gauge(on, "peephole_shared_executing_duplicate_jobs")).toBe(0) // one executing job, queued followers do not count
    expect(
      gauge(on, "peephole_shared_inflight_duplicate_jobs"),
    ).toBeGreaterThan(0)
    const off = sharedStateGauges(await readSharedState(database))
    expect(gauge(off, "peephole_shared_queue_blocked_same_key")).toBe(0)
    // an expired leader that is not recovered yet still holds the key: the followers stay blocked
    await database.query(
      "UPDATE peephole_preview_queue SET lease_expires_at = now() - interval '1 minute' WHERE status = 'leased'",
    )
    const expired = sharedStateGauges(
      await readSharedState(database, undefined, undefined, true),
    )
    expect(gauge(expired, "peephole_shared_queue_blocked_same_key")).toBe(2)
    // real duplicate execution: a second job of K past queued
    await put("installing", K, null)
    const dup = sharedStateGauges(
      await readSharedState(database, undefined, undefined, true),
    )
    expect(gauge(dup, "peephole_shared_executing_duplicate_jobs")).toBe(1)
    expect(gauge(dup, "peephole_shared_executing_duplicate_keys")).toBe(1)
    expect(JSON.stringify(dup.map((g) => [g.labels, g.value]))).not.toMatch(
      /aaaa|bbbb/,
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
      expect(sharedStateGauges(await readSharedState(tight))).toHaveLength(23)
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

  it("reads every statement from ONE snapshot (REPEATABLE READ), where READ COMMITTED would see a concurrent change", async () => {
    // inspect what the collector's setup really establishes
    const level = await database.transaction(async (client) => {
      for (const statement of SHARED_STATE_STATEMENTS.setup)
        await client.query(statement)
      const shown = await client.query<{
        transaction_isolation: string
        transaction_read_only: string
        application_name: string
      }>(
        "SELECT current_setting('transaction_isolation') AS transaction_isolation, current_setting('transaction_read_only') AS transaction_read_only, current_setting('application_name') AS application_name",
      )
      return shown.rows[0]
    })
    expect(level).toEqual({
      transaction_isolation: "repeatable read",
      transaction_read_only: "on",
      application_name: SHARED_APPLICATION_NAME,
    })
    // after the transaction the session is the product's again: no isolation level, no name left behind
    const after = await database.query<{ n: string }>(
      "SELECT current_setting('application_name') AS n",
    )
    expect(after.rows[0]?.n).not.toBe(SHARED_APPLICATION_NAME)

    // a change committed by another session between two statements of the read
    const insertJob = async () => {
      const id = await job("queued", "late", "late-key")
      return id
    }
    let injected = false
    const interfering = {
      transaction: <T>(
        operation: Parameters<typeof database.transaction<T>>[0],
        options?: Parameters<typeof database.transaction<T>>[1],
      ) =>
        database.transaction(
          (client) =>
            operation({
              query: (async (text: string, values?: readonly unknown[]) => {
                const result = await client.query(text, values)
                if (!injected && text === SHARED_STATE_STATEMENTS.staticQueue) {
                  injected = true
                  await insertJob() // another pool connection, committed at once
                }
                return result
              }) as SqlExecutor["query"],
            }),
          options,
        ),
    }
    const gauges = sharedStateGauges(await readSharedState(interfering))
    expect(injected).toBe(true)
    // the job arrived after the snapshot was taken: the whole read does not see it
    expect(
      gauge(gauges, "peephole_shared_preview_jobs_active", {
        status: "queued",
      }),
    ).toBe(0)
    // the very next read does
    const next = sharedStateGauges(await readSharedState(database))
    expect(
      gauge(next, "peephole_shared_preview_jobs_active", { status: "queued" }),
    ).toBe(1)

    // control: the same interference under the default isolation shows the job within one read
    await database.query("DELETE FROM peephole_preview_jobs")
    let injectedControl = false
    const seenInControl = await database.transaction(async (client) => {
      await client.query("SELECT count(*) FROM peephole_preview_jobs")
      if (!injectedControl) {
        injectedControl = true
        await insertJob()
      }
      const second = await client.query<{ n: string }>(
        "SELECT count(*) AS n FROM peephole_preview_jobs",
      )
      return Number(second.rows[0]?.n)
    })
    expect(seenInControl).toBe(1) // READ COMMITTED: statements of one transaction can disagree
  })

  describe("a connection that stops answering", () => {
    /** A TCP relay to the database that can be frozen: bytes are dropped, sockets stay open (a black hole). */
    async function freezableProxy() {
      const target = new URL(connectionString as string)
      let frozen = false
      const sockets = new Set<net.Socket>()
      const server = net.createServer((client) => {
        const upstream = net.connect({
          host: target.hostname,
          port: Number(target.port || 5432),
        })
        sockets.add(client)
        sockets.add(upstream)
        const closeBoth = () => {
          client.destroy()
          upstream.destroy()
        }
        client.on("error", closeBoth)
        upstream.on("error", closeBoth)
        client.on("close", closeBoth)
        upstream.on("close", closeBoth)
        client.on("data", (chunk) => {
          if (!frozen) upstream.write(chunk)
        })
        upstream.on("data", (chunk) => {
          if (!frozen) client.write(chunk)
        })
      })
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      )
      const port = (server.address() as net.AddressInfo).port
      const url = new URL(connectionString as string)
      url.hostname = "127.0.0.1"
      url.port = String(port)
      return {
        url: url.toString(),
        freeze: () => void (frozen = true),
        thaw: () => void (frozen = false),
        close: async () => {
          for (const socket of sockets) socket.destroy()
          await new Promise<void>((resolve) => server.close(() => resolve()))
        },
      }
    }
    const sessions = async (applicationName: string) => {
      const result = await database.query<{ n: string }>(
        "SELECT count(*) AS n FROM pg_stat_activity WHERE application_name = $1",
        [applicationName],
      )
      return Number(result.rows[0]?.n)
    }
    const eventually = async (
      read: () => Promise<number>,
      want: number,
      ms = 5_000,
    ) => {
      const deadline = Date.now() + ms
      let value = await read()
      while (value !== want && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50))
        value = await read()
      }
      return value
    }

    it("is destroyed on abort, so the read ends, close() returns at once and the session is gone from the server", async () => {
      const proxy = await freezableProxy()
      const name = `metrics_test_${randomUUID().slice(0, 8)}`
      const pool = new PgPoolDatabase({
        ...readPostgresConfig({
          PEEPHOLE_DATABASE_URL: proxy.url,
          PEEPHOLE_DATABASE_POOL_SIZE: "2",
        }).pool,
        application_name: name,
        connectionTimeoutMillis: 2_000,
      })
      try {
        await pool.query("SELECT 1") // an idle connection exists and will be reused
        expect(await sessions(name)).toBe(1)
        proxy.freeze() // the network now swallows everything
        const controller = new AbortController()
        const begun = Date.now()
        const reading = readSharedState(pool, undefined, controller.signal)
        await new Promise((resolve) => setTimeout(resolve, 300))
        controller.abort()
        await expect(reading).rejects.toThrow()
        expect(Date.now() - begun).toBeLessThan(3_000)
        const closing = Date.now()
        await pool.close() // would wait for a checked-out client for ever if the connection were only abandoned
        expect(Date.now() - closing).toBeLessThan(2_000)
        proxy.thaw()
        expect(await eventually(() => sessions(name), 0)).toBe(0)
      } finally {
        proxy.thaw()
        await pool.close().catch(() => undefined)
        await proxy.close()
      }
    })

    it("through the runner a timeout destroys the connection, frees the slot, and the next run succeeds after the network returns", async () => {
      const proxy = await freezableProxy()
      const name = `metrics_test_${randomUUID().slice(0, 8)}`
      const pool = new PgPoolDatabase({
        ...readPostgresConfig({
          PEEPHOLE_DATABASE_URL: proxy.url,
          PEEPHOLE_DATABASE_POOL_SIZE: "2",
        }).pool,
        application_name: name,
        connectionTimeoutMillis: 2_000,
      })
      const registry = createMetricsRegistry(collectorMetricDefinitions())
      const runner = createCollectorRunner({
        registry,
        collectors: [
          eraseCollector(
            createSharedStateCollector(pool, {
              intervalMs: 600,
              timeoutMs: 300,
            }),
          ),
        ],
      })
      const value = (family: string, name: string) =>
        registry
          .snapshot()
          .families.find((f) => f.name === family)
          ?.samples.find((x) => x.labels.join("|") === name)?.value
      try {
        await pool.query("SELECT 1")
        proxy.freeze()
        runner.start()
        await new Promise((resolve) => setTimeout(resolve, 500))
        expect(
          value("peephole_collector_runs_total", "shared_db|timeout"),
        ).toBe(1)
        expect(value("peephole_collector_last_run_ok", "shared_db")).toBe(0)
        expect(runner.running).toBe(0) // the abort really ended the work
        expect(await eventually(() => sessions(name), 0)).toBe(0) // and no connection accumulated
        proxy.thaw()
        await new Promise((resolve) => setTimeout(resolve, 1_500))
        expect(value("peephole_collector_last_run_ok", "shared_db")).toBe(1)
        expect(
          value("peephole_shared_artifact_cache_entries", ""),
        ).toBeDefined()
      } finally {
        proxy.thaw()
        await runner.stop()
        await pool.close().catch(() => undefined)
        await proxy.close()
      }
    })

    it("the collector's own session is named for the length of its transaction and never longer", async () => {
      let during = -1
      await database.transaction(async (client) => {
        for (const statement of SHARED_STATE_STATEMENTS.setup)
          await client.query(statement)
        const seen = await client.query<{ n: string }>(
          "SELECT count(*) AS n FROM pg_stat_activity WHERE application_name = $1 AND pid = pg_backend_pid()",
          [SHARED_APPLICATION_NAME],
        )
        during = Number(seen.rows[0]?.n)
      })
      expect(during).toBe(1)
      expect(await sessions(SHARED_APPLICATION_NAME)).toBe(0)
    })
  })

  it("an idle connection that the server terminates does not end the process, is logged once with a fixed code, and the pool reconnects", async () => {
    const lines: string[] = []
    const config = readPostgresConfig({
      PEEPHOLE_DATABASE_URL: connectionString,
      PEEPHOLE_DATABASE_POOL_SIZE: "2",
    }).pool
    const victim = new PgPoolDatabase(
      { ...config, application_name: "metrics_idle_victim" },
      { log: (line) => lines.push(line) },
    )
    const uncaught: unknown[] = []
    const onUncaught = (error: unknown) => void uncaught.push(error)
    process.on("uncaughtException", onUncaught)
    try {
      await victim.query("SELECT 1") // an idle pooled connection now exists
      await database.query(
        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'metrics_idle_victim'",
      )
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(uncaught).toEqual([])
      expect(lines).toHaveLength(1)
      expect(lines[0]).toMatch(
        /^\[peephole\] database: an idle connection was lost \(code=[A-Z0-9_]+\)$/,
      )
      expect(lines[0]).not.toMatch(/127\.0\.0\.1|localhost|postgres:\/\//)
      // the pool is still usable: it connects again on demand
      expect(
        (await victim.query<{ one: number }>("SELECT 1 AS one")).rows[0]?.one,
      ).toBe(1)
    } finally {
      process.off("uncaughtException", onUncaught)
      await victim.close()
    }
  })
})
