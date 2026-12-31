import type { QueryResultRow } from "pg"
import { describe, expect, it } from "vitest"

import { InMemoryPreviewJobStore } from "../services/preview-api/inMemoryAdapters"
import type {
  PostgresDatabase,
  SqlResult,
} from "../services/preview-api/postgres/database"
import { PostgresPreviewJobStore } from "../services/preview-api/postgres/jobStore"
import {
  terminalTransitionOf,
  type PreviewJobTerminalTransition,
  type StoredPreviewJob,
} from "../services/preview-api/ports"

const base: StoredPreviewJob = {
  id: "job-00000001",
  requesterId: "user-1",
  repository: {
    repositoryId: 1,
    owner: "acme",
    name: "web",
    commitSha: "0123456789abcdef0123456789abcdef01234567",
  },
  plan: {
    contractVersion: "static-v1",
    repository: {
      repositoryId: 1,
      owner: "acme",
      name: "web",
      commitSha: "0123456789abcdef0123456789abcdef01234567",
    },
    sourceRoot: ".",
    packageManager: "npm",
    installCommand: "npm ci",
    buildCommand: "npm run build",
    outputDirectory: "dist",
  },
  cacheKey: "cache-key",
  cacheStatus: "miss",
  status: "publishing",
  artifact: null,
  errorCode: null,
  errorMessage: null,
  createdAt: "2026-09-02T00:00:00.000Z",
  updatedAt: "2026-09-02T00:00:00.000Z",
  expiresAt: "2026-09-02T01:00:00.000Z",
}

function row(job: StoredPreviewJob, elapsed?: number | null) {
  return {
    id: job.id,
    requester_id: job.requesterId,
    idempotency_key: "request-0000000001",
    request_fingerprint: "fingerprint",
    repository: job.repository,
    plan: job.plan,
    cache_key: job.cacheKey,
    cache_status: job.cacheStatus,
    status: job.status,
    artifact: job.artifact,
    error_code: job.errorCode,
    error_message: job.errorMessage,
    created_at: job.createdAt,
    updated_at: job.updatedAt,
    expires_at: job.expiresAt,
    ...(elapsed === undefined ? {} : { terminal_elapsed_ms: elapsed }),
  }
}

class Scripted implements PostgresDatabase {
  readonly queries: Array<{ text: string; values?: readonly unknown[] }> = []
  constructor(
    private readonly responses: Array<SqlResult<QueryResultRow>>,
    private readonly failCommit = false,
  ) {}
  async query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<SqlResult<R>> {
    this.queries.push({ text, values })
    return (this.responses.shift() ?? { rows: [], rowCount: 0 }) as SqlResult<R>
  }
  async transaction<T>(
    operation: (client: Scripted) => Promise<T>,
  ): Promise<T> {
    const value = await operation(this)
    if (this.failCommit) throw new Error("commit failed")
    return value
  }
  async ping(): Promise<boolean> {
    return true
  }
  async close(): Promise<void> {}
}
const rows = (value: QueryResultRow[]): SqlResult<QueryResultRow> => ({
  rows: value,
  rowCount: value.length,
})

function collect() {
  const seen: PreviewJobTerminalTransition[] = []
  return {
    seen,
    observer: (t: PreviewJobTerminalTransition) => void seen.push(t),
  }
}

describe("terminalTransitionOf: only an active job that becomes ready or failed", () => {
  it("is a transition from every active status to ready or failed, and nothing else", () => {
    for (const before of [
      "queued",
      "fetching",
      "installing",
      "building",
      "publishing",
    ] as const) {
      expect(terminalTransitionOf(before, "ready")).toBe("ready")
      expect(terminalTransitionOf(before, "failed")).toBe("failed")
      expect(terminalTransitionOf(before, "building")).toBeUndefined()
      expect(terminalTransitionOf(before, "cancelled")).toBeUndefined()
      expect(terminalTransitionOf(before, "expired")).toBeUndefined()
    }
    for (const before of ["ready", "failed", "cancelled", "expired"] as const)
      for (const after of ["ready", "failed", "expired"] as const)
        expect(terminalTransitionOf(before, after)).toBeUndefined()
  })
})

describe("PostgresPreviewJobStore terminal observation", () => {
  const ready = { ...base, status: "ready" as const }

  it("reports the database-clock elapsed time of the statement that already runs, with no extra query", async () => {
    const database = new Scripted([
      rows([row(base)]),
      rows([row(ready, 4321.5)]),
    ])
    const { seen, observer } = collect()
    const updated = await new PostgresPreviewJobStore(database).update(
      base.id,
      (current) => ({ ...current, status: "ready" }),
      observer,
    )
    expect(updated.status).toBe("ready")
    expect(seen).toEqual([{ result: "ready", elapsedMs: 4321.5 }])
    expect(database.queries).toHaveLength(2) // the SELECT FOR UPDATE and the UPDATE, as before
    const update = database.queries[1]?.text ?? ""
    expect(update).toContain("clock_timestamp()")
    expect(update).toContain("peephole_preview_queue")
    // no application time goes into the elapsed value
    expect(database.queries[1]?.values).not.toContain(4321.5)
    expect(update).not.toMatch(
      /\$\d+\s*-\s*queue\.created_at|queue\.created_at\s*-\s*\$\d+/,
    )
  })

  it("an unknown elapsed value (no queue row, NULL, negative, not finite) is reported as unknown, never 0", async () => {
    for (const elapsed of [
      null,
      undefined,
      -5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "12" as unknown as number,
    ]) {
      const database = new Scripted([
        rows([row(base)]),
        rows([row(ready, elapsed)]),
      ])
      const { seen, observer } = collect()
      await new PostgresPreviewJobStore(database).update(
        base.id,
        (current) => ({ ...current, status: "ready" }),
        observer,
      )
      expect(seen).toEqual([{ result: "ready" }])
      expect("elapsedMs" in (seen[0] ?? {})).toBe(false)
    }
  })

  it("a measured 0 is a real 0; a negative value is unknown, and the SQL never turns one into the other", async () => {
    const zero = new Scripted([rows([row(base)]), rows([row(ready, 0)])])
    const seen = collect()
    await new PostgresPreviewJobStore(zero).update(
      base.id,
      (c) => ({ ...c, status: "ready" }),
      seen.observer,
    )
    expect(seen.seen).toEqual([{ result: "ready", elapsedMs: 0 }])
    expect(zero.queries[1]?.text).not.toMatch(/GREATEST/i)
  })

  it("without an observer the UPDATE is the plain one: no queue read, no clock, no elapsed column", async () => {
    const database = new Scripted([rows([row(base)]), rows([row(ready)])])
    await new PostgresPreviewJobStore(database).update(base.id, (c) => ({
      ...c,
      status: "ready",
    }))
    const text = database.queries[1]?.text ?? ""
    expect(text).toContain("RETURNING *")
    expect(text).not.toContain("clock_timestamp")
    expect(text).not.toContain("peephole_preview_queue")
    expect(text).not.toContain("terminal_elapsed_ms")
  })

  it("with an observer, only a real active -> terminal update carries the calculation (not progress, not a replay)", async () => {
    const cases: Array<
      [StoredPreviewJob["status"], StoredPreviewJob["status"], boolean]
    > = [
      ["publishing", "ready", true],
      ["building", "failed", true],
      ["publishing", "publishing", false],
      ["building", "publishing", false],
      ["ready", "ready", false],
      ["failed", "failed", false],
      ["ready", "expired", false],
    ]
    for (const [before, after, measured] of cases) {
      const database = new Scripted([
        rows([row({ ...base, status: before })]),
        rows([row({ ...base, status: after })]),
      ])
      await new PostgresPreviewJobStore(database).update(
        base.id,
        (c) => ({ ...c, status: after }),
        () => undefined,
      )
      const text = database.queries[1]?.text ?? ""
      expect(text.includes("clock_timestamp"), `${before} -> ${after}`).toBe(
        measured,
      )
      expect(database.queries).toHaveLength(2)
    }
  })

  it("a failed transition is observed as failed", async () => {
    const failed = { ...base, status: "failed" as const }
    const database = new Scripted([rows([row(base)]), rows([row(failed, 10)])])
    const { seen, observer } = collect()
    await new PostgresPreviewJobStore(database).update(
      base.id,
      (current) => ({ ...current, status: "failed" }),
      observer,
    )
    expect(seen).toEqual([{ result: "failed", elapsedMs: 10 }])
  })

  it("no observation for a non-terminal change, a replay of a terminal job, or an unchanged job", async () => {
    const cases: Array<[StoredPreviewJob, StoredPreviewJob["status"]]> = [
      [base, "publishing"], // unchanged
      [{ ...base, status: "building" }, "publishing"], // progress
      [{ ...base, status: "ready" }, "ready"], // replayed completion
      [{ ...base, status: "failed" }, "failed"], // replayed failure
      [{ ...base, status: "failed" }, "ready"],
      [{ ...base, status: "ready" }, "expired"],
    ]
    for (const [before, after] of cases) {
      const database = new Scripted([
        rows([row(before)]),
        rows([row({ ...before, status: after }, 99)]),
      ])
      const { seen, observer } = collect()
      await new PostgresPreviewJobStore(database).update(
        before.id,
        (current) => ({ ...current, status: after }),
        observer,
      )
      expect(seen, `${before.status} -> ${after}`).toEqual([])
    }
  })

  it("nothing is observed when the update throws or the transaction does not commit", async () => {
    const thrown = collect()
    await expect(
      new PostgresPreviewJobStore(new Scripted([rows([row(base)])])).update(
        base.id,
        () => {
          throw new Error("invalid transition")
        },
        thrown.observer,
      ),
    ).rejects.toThrow("invalid transition")
    expect(thrown.seen).toEqual([])

    const uncommitted = collect()
    await expect(
      new PostgresPreviewJobStore(
        new Scripted([rows([row(base)]), rows([row(ready, 5)])], true),
      ).update(
        base.id,
        (c) => ({ ...c, status: "ready" }),
        uncommitted.observer,
      ),
    ).rejects.toThrow("commit failed")
    expect(uncommitted.seen).toEqual([])
  })

  it("an observer that throws changes neither the result nor the error behaviour", async () => {
    const database = new Scripted([rows([row(base)]), rows([row(ready, 7)])])
    await expect(
      new PostgresPreviewJobStore(database).update(
        base.id,
        (c) => ({ ...c, status: "ready" }),
        () => {
          throw new Error("observer broke")
        },
      ),
    ).resolves.toMatchObject({ status: "ready" })
  })

  it("without an observer the update returns exactly what it did before", async () => {
    const database = new Scripted([rows([row(base)]), rows([row(ready, 7)])])
    const updated = await new PostgresPreviewJobStore(database).update(
      base.id,
      (c) => ({ ...c, status: "ready" }),
    )
    expect(updated).toEqual({ ...base, requesterId: "user-1", status: "ready" })
    expect("terminal_elapsed_ms" in updated).toBe(false)
  })
})

describe("InMemoryPreviewJobStore terminal observation", () => {
  async function seeded(status: StoredPreviewJob["status"]) {
    const store = new InMemoryPreviewJobStore()
    await store.createOrGet({
      requesterId: "user-1",
      idempotencyKey: "request-0000000001",
      requestFingerprint: "fingerprint",
      job: { ...base, status },
    })
    return store
  }

  it("observes a real transition once, without a duration (it has no database clock)", async () => {
    const store = await seeded("publishing")
    const { seen, observer } = collect()
    await store.update(base.id, (c) => ({ ...c, status: "ready" }), observer)
    expect(seen).toEqual([{ result: "ready" }])
    // the replay of the same completion is not a new completion
    await store.update(base.id, (c) => ({ ...c, status: "ready" }), observer)
    expect(seen).toHaveLength(1)
  })

  it("does not observe an update that throws, and swallows an observer that throws", async () => {
    const store = await seeded("publishing")
    const { seen, observer } = collect()
    await expect(
      store.update(
        base.id,
        () => {
          throw new Error("invalid")
        },
        observer,
      ),
    ).rejects.toThrow("invalid")
    expect(seen).toEqual([])
    await expect(
      store.update(
        base.id,
        (c) => ({ ...c, status: "failed" }),
        () => {
          throw new Error("observer broke")
        },
      ),
    ).resolves.toMatchObject({ status: "failed" })
  })
})
