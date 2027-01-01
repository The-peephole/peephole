import { describe, expect, it } from "vitest"

import {
  SHARED_STATE_STATEMENTS,
  SHARED_TRANSACTION_BUDGET_MS,
  createSharedStateCollector,
  readSharedState,
  sharedStateGauges,
  type SharedStateReader,
} from "../services/observability/sharedStateCollector"
import type { SqlExecutor } from "../services/preview-api/postgres/database"

/** A scripted reader: rows by statement text, a record of what ran, and of the connection lifecycle. */
function scripted(
  rows: Partial<Record<keyof typeof SHARED_STATE_STATEMENTS, unknown[]>> = {},
  options: { failAt?: string; clock?: () => number } = {},
) {
  const log = { statements: [] as string[], entered: 0, left: 0, rolledBack: 0 }
  const answers = new Map<string, unknown[]>([
    [SHARED_STATE_STATEMENTS.staticQueue, rows.staticQueue ?? [zeroQueue]],
    [
      SHARED_STATE_STATEMENTS.fullstackQueue,
      rows.fullstackQueue ?? [zeroQueue],
    ],
    [SHARED_STATE_STATEMENTS.activeJobs, rows.activeJobs ?? []],
    [
      SHARED_STATE_STATEMENTS.duplicates,
      rows.duplicates ?? [{ duplicate_jobs: "0", duplicate_keys: "0" }],
    ],
    [
      SHARED_STATE_STATEMENTS.executingDuplicates,
      rows.executingDuplicates ?? [
        { duplicate_jobs: "0", duplicate_keys: "0" },
      ],
    ],
    [
      SHARED_STATE_STATEMENTS.blockedSameKey,
      rows.blockedSameKey ?? [{ blocked: "0" }],
    ],
    [
      SHARED_STATE_STATEMENTS.perRequester,
      rows.perRequester ?? [{ max_active: "0" }],
    ],
    [
      SHARED_STATE_STATEMENTS.artifactCache,
      rows.artifactCache ?? [{ live: "0", expired: "0" }],
    ],
  ])
  const reader: SharedStateReader = {
    async transaction<T>(operation: (client: SqlExecutor) => Promise<T>) {
      log.entered += 1
      try {
        return await operation({
          query: async (text: string) => {
            log.statements.push(text)
            if (options.failAt && text.includes(options.failAt))
              throw new Error(
                "canceling statement due to statement timeout /secret",
              )
            const found = answers.get(text)
            return {
              rows: (found ?? []) as never[],
              rowCount: found?.length ?? 0,
            }
          },
        })
      } catch (error) {
        log.rolledBack += 1
        throw error
      } finally {
        log.left += 1
      }
    },
  }
  return { reader, log }
}

const zeroQueue = {
  queued: "0",
  delayed: "0",
  leased: "0",
  expired: "0",
  oldest_age: 0,
}

describe("statements", () => {
  const all = [
    ...SHARED_STATE_STATEMENTS.setup,
    SHARED_STATE_STATEMENTS.staticQueue,
    SHARED_STATE_STATEMENTS.fullstackQueue,
    SHARED_STATE_STATEMENTS.activeJobs,
    SHARED_STATE_STATEMENTS.duplicates,
    SHARED_STATE_STATEMENTS.executingDuplicates,
    SHARED_STATE_STATEMENTS.blockedSameKey,
    SHARED_STATE_STATEMENTS.perRequester,
    SHARED_STATE_STATEMENTS.artifactCache,
  ]
  it("are read-only: only SELECT, SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY and SET LOCAL, nothing that writes, locks or changes a schema", () => {
    for (const statement of all) {
      const text = statement.trim()
      expect(text, text).toMatch(
        /^(SELECT|SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY$|SET LOCAL )/,
      )
      expect(text, text).not.toMatch(
        /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|GRANT|REVOKE|COPY|VACUUM|ANALYZE|LOCK|NOTIFY|LISTEN|CALL|DO)\b/i,
      )
      expect(text, text).not.toMatch(
        /\bFOR\s+(UPDATE|SHARE|NO KEY UPDATE|KEY SHARE)\b/i,
      )
      expect(text, text).not.toMatch(/;/)
    }
  })
  it("begin with one REPEATABLE READ, READ ONLY snapshot and bound every statement, lock wait and idle time", () => {
    expect(SHARED_STATE_STATEMENTS.setup[0]).toBe(
      "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY",
    )
    expect(SHARED_STATE_STATEMENTS.setup.join(" ")).toMatch(
      /statement_timeout = 3000/,
    )
    expect(SHARED_STATE_STATEMENTS.setup.join(" ")).toMatch(
      /lock_timeout = 500/,
    )
    expect(SHARED_STATE_STATEMENTS.setup.join(" ")).toMatch(
      /idle_in_transaction_session_timeout = 5000/,
    )
  })
  it("take their ages from the database clock and return no identifier", () => {
    for (const sql of [
      SHARED_STATE_STATEMENTS.staticQueue,
      SHARED_STATE_STATEMENTS.fullstackQueue,
    ])
      expect(sql).toMatch(/now\(\)/)
    // the only columns that leave a statement are counts, ages and a status that is mapped to a closed set
    expect(SHARED_STATE_STATEMENTS.duplicates).not.toMatch(
      /SELECT[^)]*\bcache_key\b[^)]*FROM \(/,
    )
    expect(SHARED_STATE_STATEMENTS.perRequester.split("FROM (")[0]).not.toMatch(
      /requester_id/,
    )
  })
  it("only the two families that have a PostgreSQL queue are read: the backend queue is in memory", () => {
    expect(SHARED_STATE_STATEMENTS.staticQueue).toContain(
      "peephole_preview_queue",
    )
    expect(SHARED_STATE_STATEMENTS.fullstackQueue).toContain(
      "peephole_fullstack_queue",
    )
    expect(all.join("\n")).not.toMatch(/backend/i)
  })
})

describe("readSharedState", () => {
  it("reads everything in one transaction on one connection, setup first, and releases it", async () => {
    const { reader, log } = scripted()
    await readSharedState(reader)
    expect(log.entered).toBe(1)
    expect(log.left).toBe(1)
    expect(
      log.statements.slice(0, SHARED_STATE_STATEMENTS.setup.length),
    ).toEqual([...SHARED_STATE_STATEMENTS.setup])
    expect(log.statements).toHaveLength(
      SHARED_STATE_STATEMENTS.setup.length + 7,
    )
  })

  it("an empty database is a real zero everywhere (a successful read), not unknown", async () => {
    const { reader } = scripted()
    const facts = await readSharedState(reader)
    const gauges = sharedStateGauges(facts)
    expect(gauges.length).toBe(23) // 2 families x 5, 5 statuses, 8 singles
    for (const gauge of gauges) expect(gauge.value).toBe(0)
    expect(facts.activeByStatus).toEqual({
      queued: 0,
      fetching: 0,
      installing: 0,
      building: 0,
      publishing: 0,
    })
  })

  it("maps counts as strings (pg bigint), per family, and distinguishes runnable, delayed, leased and expired", async () => {
    const { reader } = scripted({
      staticQueue: [
        {
          queued: "3",
          delayed: "2",
          leased: "4",
          expired: "1",
          oldest_age: 12.5,
        },
      ],
      fullstackQueue: [
        { queued: "0", delayed: "1", leased: "0", expired: "0", oldest_age: 0 },
      ],
      activeJobs: [
        { status: "queued", n: "5" },
        { status: "building", n: "2" },
        { status: "ready", n: "9" }, // not an active status: ignored
        { status: "weird", n: "1" },
      ],
      duplicates: [{ duplicate_jobs: "4", duplicate_keys: "2" }],
      perRequester: [{ max_active: "3" }],
      artifactCache: [{ live: "10", expired: "2" }],
    })
    const gauges = sharedStateGauges(await readSharedState(reader))
    const find = (name: string, labels?: Record<string, string>) =>
      gauges.find(
        (g) =>
          g.name === name &&
          (!labels ||
            Object.entries(labels).every(([k, v]) => g.labels?.[k] === v)),
      )?.value
    expect(
      find("peephole_shared_queue_depth", {
        family: "static",
        state: "queued",
      }),
    ).toBe(3)
    expect(
      find("peephole_shared_queue_depth", {
        family: "static",
        state: "delayed",
      }),
    ).toBe(2)
    expect(
      find("peephole_shared_queue_depth", {
        family: "static",
        state: "leased",
      }),
    ).toBe(4)
    expect(
      find("peephole_shared_queue_expired_leases", { family: "static" }),
    ).toBe(1)
    expect(
      find("peephole_shared_queue_oldest_available_age_seconds", {
        family: "static",
      }),
    ).toBe(12.5)
    expect(
      find("peephole_shared_queue_depth", {
        family: "fullstack",
        state: "delayed",
      }),
    ).toBe(1)
    expect(
      find("peephole_shared_preview_jobs_active", { status: "queued" }),
    ).toBe(5)
    expect(
      find("peephole_shared_preview_jobs_active", { status: "building" }),
    ).toBe(2)
    expect(
      find("peephole_shared_preview_jobs_active", { status: "fetching" }),
    ).toBe(0)
    expect(find("peephole_shared_inflight_duplicate_jobs")).toBe(4)
    expect(find("peephole_shared_inflight_duplicate_keys")).toBe(2)
    expect(find("peephole_shared_max_active_jobs_per_requester")).toBe(3)
    expect(find("peephole_shared_artifact_cache_entries")).toBe(10)
    expect(find("peephole_shared_artifact_cache_expired_unpurged")).toBe(2)
    // the backend family has no PostgreSQL queue: no series is produced for it
    expect(gauges.some((g) => g.labels?.family === "backend")).toBe(false)
  })

  it.each([
    ["a negative count", { activeJobs: [{ status: "queued", n: "-1" }] }],
    [
      "a non-numeric count",
      { duplicates: [{ duplicate_jobs: "many", duplicate_keys: "0" }] },
    ],
    ["a missing row", { perRequester: [] }],
    [
      "two rows",
      {
        artifactCache: [
          { live: "1", expired: "0" },
          { live: "1", expired: "0" },
        ],
      },
    ],
    ["a missing column", { staticQueue: [{ queued: "1" }] }],
    [
      "an infinite age",
      {
        fullstackQueue: [
          { ...zeroQueue, oldest_age: Number.POSITIVE_INFINITY },
        ],
      },
    ],
  ])("%s is an error, never a number", async (_label, rows) => {
    const { reader, log } = scripted(rows as never)
    await expect(readSharedState(reader)).rejects.toThrow()
    expect(log.left).toBe(1) // the connection is released on the error path too
  })

  it("a statement timeout or closed connection rejects and still releases the connection", async () => {
    const { reader, log } = scripted({}, { failAt: "peephole_preview_jobs" })
    await expect(readSharedState(reader)).rejects.toThrow()
    expect(log.entered).toBe(log.left)
    expect(log.rolledBack).toBe(1)
  })

  it("abandons a transaction that exceeds its budget between statements", async () => {
    let now = 0
    const { reader, log } = scripted()
    const ticking: SharedStateReader = {
      transaction: (operation) =>
        reader.transaction(async (client) =>
          operation({
            query: async (text, values) => {
              now += SHARED_TRANSACTION_BUDGET_MS / 3 + 1
              return client.query(text, values)
            },
          }),
        ),
    }
    await expect(readSharedState(ticking, () => now)).rejects.toThrow(
      "METRICS_SHARED_STATE_BUDGET",
    )
    expect(log.left).toBe(1)
    expect(log.statements.length).toBeLessThan(10)
  })
})

describe("as a collector", () => {
  it("is the shared_db collector with sane timing and owns every shared series, including the backend family it never sets", () => {
    const collector = createSharedStateCollector(scripted().reader)
    expect(collector.name).toBe("shared_db")
    expect(collector.timeoutMs).toBeLessThan(collector.intervalMs)
    const names = new Set(collector.owned.map((s) => s.name))
    expect(names.size).toBe(12)
    expect(collector.owned.some((s) => s.labels?.family === "backend")).toBe(
      true,
    )
  })
  it("carries no identifier into its values", async () => {
    const { reader } = scripted({
      activeJobs: [
        { status: "queued", n: "1", requester_id: "user-42", cache_key: "k-1" },
      ],
    })
    const text = JSON.stringify(
      sharedStateGauges(await readSharedState(reader)).map((g) => [
        g.labels,
        g.value,
      ]),
    )
    expect(text).not.toMatch(/user-42|k-1|requester|cache_key/)
  })
})

describe("transaction options", () => {
  it("the read is handed an abort signal and a client-side deadline, so a connection that stops answering is destroyed", async () => {
    let seen: { signal?: AbortSignal; abortAfterMs?: number } | undefined
    const reader: SharedStateReader = {
      transaction: async (_operation, options) => {
        seen = options
        throw new Error("stop here")
      },
    }
    const controller = new AbortController()
    await expect(
      readSharedState(reader, undefined, controller.signal),
    ).rejects.toThrow("stop here")
    expect(seen?.signal).toBe(controller.signal)
    expect(seen?.abortAfterMs).toBeGreaterThan(SHARED_TRANSACTION_BUDGET_MS)
    expect(seen?.abortAfterMs).toBeLessThan(60_000)
  })
  it("the collector forwards the runner's signal to the read", async () => {
    let seen: AbortSignal | undefined
    const reader: SharedStateReader = {
      transaction: async (_operation, options) => {
        seen = options?.signal
        throw new Error("stop here")
      },
    }
    const collector = createSharedStateCollector(reader)
    const controller = new AbortController()
    await expect(
      Promise.resolve(collector.collect(controller.signal)),
    ).rejects.toThrow()
    expect(seen).toBe(controller.signal)
  })
})

describe("Singleflight gauges", () => {
  it("executing duplicates count only jobs past queued and are separate from the in-flight duplicate gauges", async () => {
    expect(SHARED_STATE_STATEMENTS.executingDuplicates).toMatch(
      /status IN \('fetching', 'installing', 'building', 'publishing'\)/,
    )
    expect(SHARED_STATE_STATEMENTS.executingDuplicates).not.toMatch(/queued/)
    const { reader } = scripted({
      duplicates: [{ duplicate_jobs: "5", duplicate_keys: "2" }],
      executingDuplicates: [{ duplicate_jobs: "1", duplicate_keys: "1" }],
    })
    const facts = await readSharedState(reader)
    const gauges = sharedStateGauges(facts)
    const value = (name: string) => gauges.find((g) => g.name === name)?.value
    expect(value("peephole_shared_inflight_duplicate_jobs")).toBe(5)
    expect(value("peephole_shared_executing_duplicate_jobs")).toBe(1)
    expect(value("peephole_shared_executing_duplicate_keys")).toBe(1)
  })
  it("off: the blocked statement is never sent and the gauge is 0; on: it is asked, read only, and identifier free", async () => {
    const off = scripted({ blockedSameKey: [{ blocked: "9" }] })
    const offFacts = await readSharedState(off.reader)
    expect(offFacts.queueBlockedSameKey).toBe(0)
    expect(off.log.statements).not.toContain(
      SHARED_STATE_STATEMENTS.blockedSameKey,
    )
    const on = scripted({ blockedSameKey: [{ blocked: "9" }] })
    const onFacts = await readSharedState(on.reader, undefined, undefined, true)
    expect(onFacts.queueBlockedSameKey).toBe(9)
    expect(on.log.statements).toContain(SHARED_STATE_STATEMENTS.blockedSameKey)
    expect(SHARED_STATE_STATEMENTS.blockedSameKey).not.toMatch(
      /SELECT[^F]*job_id/,
    )
  })
})
