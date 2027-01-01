import { describe, expect, it } from "vitest"

import { readQueueSingleflight } from "../services/production/config"
import type {
  PostgresDatabase,
  SqlResult,
} from "../services/preview-api/postgres/database"
import {
  LEASE_STATEMENT_FOR_TESTS,
  PostgresPreviewQueue,
} from "../services/preview-api/postgres/queue"
import { SINGLEFLIGHT_CLAIM_INDEX } from "../services/preview-api/postgres/singleflight"

/** The lease statement as it was on main before Singleflight (whitespace collapsed). */
const LEGACY_LEASE =
  "WITH lease_clock AS ( SELECT GREATEST($2::timestamptz, clock_timestamp()) AS lease_now ), candidate AS ( SELECT queue.job_id, lease_clock.lease_now, CASE queue.status WHEN 'queued' THEN queue.available_at ELSE queue.lease_expires_at END AS runnable_since FROM peephole_preview_queue AS queue CROSS JOIN lease_clock WHERE ( queue.status = 'queued' AND queue.available_at <= lease_clock.lease_now ) OR ( queue.status = 'leased' AND queue.lease_expires_at <= lease_clock.lease_now ) ORDER BY queue.available_at ASC, queue.created_at ASC FOR UPDATE OF queue SKIP LOCKED LIMIT 1 ) UPDATE peephole_preview_queue AS queue SET status = 'leased', lease_owner = $1, lease_expires_at = candidate.lease_now + ($3::double precision * interval '1 millisecond'), attempts = queue.attempts + 1, updated_at = candidate.lease_now FROM candidate WHERE queue.job_id = candidate.job_id RETURNING queue.payload, queue.attempts, -- Measured on the database clock only: lease_now may be the worker's -- (possibly skewed) clock, which must not inflate the metric. -- GREATEST ignores NULL (it would answer 0), so test for it first. CASE WHEN candidate.runnable_since IS NULL THEN NULL ELSE GREATEST( 0, EXTRACT( EPOCH FROM (clock_timestamp() - candidate.runnable_since) ) * 1000 )::double precision END AS queue_wait_ms"
const WS = new RegExp(String.fromCharCode(92) + "s+", "g")
const collapse = (text: string) => text.replace(WS, " ").trim()

describe("lease statement", () => {
  it("off: exactly the statement that existed before the feature (whitespace aside), and it never mentions the claim", () => {
    const off = LEASE_STATEMENT_FOR_TESTS(false)
    expect(collapse(off)).toBe(LEGACY_LEASE)
    expect(off).not.toContain("singleflight")
    expect(off).not.toContain("sibling")
  })
  it("on: the runnable condition is parenthesised as a whole before the sibling filter, and the claim is recorded", () => {
    const on = collapse(LEASE_STATEMENT_FOR_TESTS(true))
    expect(on).toContain(
      "WHERE ( ( queue.status = 'queued' AND queue.available_at <= lease_clock.lease_now ) OR ( queue.status = 'leased' AND queue.lease_expires_at <= lease_clock.lease_now ) ) AND NOT (",
    )
    expect(on).toContain("singleflight_key = candidate.claim_key")
    expect(on).toContain(
      "sibling.lease_expires_at > lease_clock.lease_now OR queue.status = 'queued' OR sibling.singleflight_key = queue.payload->>'cacheKey'",
    )
    // queue wait and ordering are untouched
    expect(on).toContain(
      "ORDER BY queue.available_at ASC, queue.created_at ASC FOR UPDATE OF queue SKIP LOCKED LIMIT 1",
    )
    expect(on).toContain("END AS queue_wait_ms")
    expect(on).toContain("~ '^[0-9a-f]{64}$'")
  })
})

class Scripted implements PostgresDatabase {
  readonly queries: Array<{ text: string; values?: readonly unknown[] }> = []
  constructor(
    private readonly steps: Array<SqlResult<Record<string, unknown>> | Error>,
  ) {}
  async query<R extends Record<string, unknown>>(
    text: string,
    values?: readonly unknown[],
  ): Promise<SqlResult<R>> {
    this.queries.push({ text, values })
    const step = this.steps.shift() ?? { rows: [], rowCount: 0 }
    if (step instanceof Error) throw step
    return step as SqlResult<R>
  }
  async transaction<T>(
    operation: (client: Scripted) => Promise<T>,
  ): Promise<T> {
    return operation(this)
  }
  async ping(): Promise<boolean> {
    return true
  }
  async close(): Promise<void> {}
}
const conflict = (constraint = SINGLEFLIGHT_CLAIM_INDEX) =>
  Object.assign(new Error("duplicate key value"), {
    code: "23505",
    constraint,
  })
const row = {
  payload: { jobId: "job-1", cacheKey: "a".repeat(64) },
  attempts: 1,
  queue_wait_ms: 5,
}

describe("lease() and a lost claim race", () => {
  it("off: a unique violation is an ordinary error, the statement runs once", async () => {
    const db = new Scripted([conflict()])
    await expect(
      new PostgresPreviewQueue(db).lease("worker-1", new Date(), 5000),
    ).rejects.toMatchObject({ code: "23505" })
    expect(db.queries).toHaveLength(1)
  })
  it("on: a lost race is retried once and the second look leases", async () => {
    const db = new Scripted([conflict(), { rows: [row], rowCount: 1 }])
    const lease = await new PostgresPreviewQueue(db, {
      singleflight: true,
    }).lease("worker-1", new Date(), 5000)
    expect(lease?.attempts).toBe(1)
    expect(db.queries).toHaveLength(2)
    expect(db.queries[1]?.text).toBe(db.queries[0]?.text)
  })
  it("on: two lost races in a row mean nothing to lease now: not an error and not a third try", async () => {
    const db = new Scripted([conflict(), conflict()])
    expect(
      await new PostgresPreviewQueue(db, { singleflight: true }).lease(
        "worker-1",
        new Date(),
        5000,
      ),
    ).toBeNull()
    expect(db.queries).toHaveLength(2)
  })
  it("on: a unique violation of anything else, or any other error, propagates (also on the retry)", async () => {
    const other = conflict("peephole_preview_queue_pkey")
    const queue = (steps: Array<Error>) =>
      new PostgresPreviewQueue(new Scripted(steps), { singleflight: true })
    await expect(queue([other]).lease("w", new Date(), 5000)).rejects.toBe(
      other,
    )
    const boom = new Error("connection reset")
    await expect(queue([boom]).lease("w", new Date(), 5000)).rejects.toBe(boom)
    await expect(
      queue([conflict(), other]).lease("w", new Date(), 5000),
    ).rejects.toBe(other)
  })
  it("on: the other queue operations are exactly as before (no claim handling)", async () => {
    const one = { rows: [], rowCount: 1 }
    const db = new Scripted([one, one, one, one])
    const queue = new PostgresPreviewQueue(db, { singleflight: true })
    await queue.acknowledge("job-1", "worker-1", 1)
    await queue.release("job-1", "worker-1", new Date(), 1)
    await queue.renew("job-1", "worker-1", 1, 5000)
    await queue.cancel("job-1")
    expect(db.queries).toHaveLength(4)
    for (const query of db.queries)
      expect(query.text).not.toContain("singleflight")
  })
})

describe("readQueueSingleflight", () => {
  it("only an exact 1 enables it; unset, empty and 0 disable it; anything else is an error", () => {
    expect(readQueueSingleflight({})).toBe(false)
    expect(readQueueSingleflight({ PEEPHOLE_QUEUE_SINGLEFLIGHT: "" })).toBe(
      false,
    )
    expect(readQueueSingleflight({ PEEPHOLE_QUEUE_SINGLEFLIGHT: "0" })).toBe(
      false,
    )
    expect(readQueueSingleflight({ PEEPHOLE_QUEUE_SINGLEFLIGHT: "1" })).toBe(
      true,
    )
    expect(readQueueSingleflight({ PEEPHOLE_QUEUE_SINGLEFLIGHT: " 1 " })).toBe(
      true,
    )
    for (const bad of ["true", "yes", "2", "on", "01"])
      expect(() =>
        readQueueSingleflight({ PEEPHOLE_QUEUE_SINGLEFLIGHT: bad }),
      ).toThrow(/must be 0 or 1/)
  })
})
