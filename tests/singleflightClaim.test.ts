import { readFile } from "node:fs/promises"
import { describe, expect, it } from "vitest"

import {
  SINGLEFLIGHT_CLAIM_INDEX,
  claimableCacheKey,
  isSingleflightClaimConflict,
} from "../services/preview-api/postgres/singleflight"

const KEY = "0123456789abcdef".repeat(4)

describe("claimableCacheKey", () => {
  it("accepts exactly the 64 lowercase hex characters of a cache key", () => {
    expect(claimableCacheKey({ cacheKey: KEY })).toBe(KEY)
  })
  it("everything else is not claimable: the job then behaves as it does without the feature", () => {
    for (const bad of [
      undefined,
      null,
      "",
      KEY.toUpperCase(),
      KEY.slice(1),
      `${KEY}a`,
      ` ${KEY}`,
      `${KEY}\n`,
      "g".repeat(64),
      123,
      { toString: () => KEY },
    ])
      expect(claimableCacheKey({ cacheKey: bad })).toBeUndefined()
    for (const payload of [undefined, null, "x", 5, [], {}])
      expect(claimableCacheKey(payload)).toBeUndefined()
  })
})

describe("isSingleflightClaimConflict", () => {
  it("is true only for a unique violation of the claim index", () => {
    expect(
      isSingleflightClaimConflict({
        code: "23505",
        constraint: SINGLEFLIGHT_CLAIM_INDEX,
      }),
    ).toBe(true)
    expect(
      isSingleflightClaimConflict({
        code: "23505",
        constraint: "peephole_preview_queue_pkey",
      }),
    ).toBe(false)
    expect(isSingleflightClaimConflict({ code: "23505" })).toBe(false)
    expect(
      isSingleflightClaimConflict({
        code: "23514",
        constraint: SINGLEFLIGHT_CLAIM_INDEX,
      }),
    ).toBe(false)
    expect(isSingleflightClaimConflict(new Error("duplicate key"))).toBe(false)
    expect(isSingleflightClaimConflict(null)).toBe(false)
    expect(isSingleflightClaimConflict("23505")).toBe(false)
  })
})

describe("migration 006 text", () => {
  it("is additive and idempotent, and constrains only claimed leased rows", async () => {
    const sql = await readFile(
      new URL(
        "../services/preview-api/postgres/migrations/006_queue_singleflight_claim.sql",
        import.meta.url,
      ),
      "utf8",
    )
    expect(sql).toContain("ADD COLUMN IF NOT EXISTS singleflight_key text")
    expect(sql).toContain(
      "CREATE UNIQUE INDEX IF NOT EXISTS " + SINGLEFLIGHT_CLAIM_INDEX,
    )
    expect(sql).toContain(
      "WHERE singleflight_key IS NOT NULL AND status = 'leased'",
    )
    expect(sql).toContain(
      "CHECK (singleflight_key IS NULL OR singleflight_key ~ '^[0-9a-f]{64}$')",
    )
    // nothing destructive and no backfill: existing rows and running jobs are never touched
    expect(sql).not.toMatch(/^[ ]*(DROP|DELETE|TRUNCATE|UPDATE)[ ]/im)
    // the claim lives as long as the lease: a trigger clears it when a row leaves the leased state
    expect(sql).toContain("BEFORE UPDATE OF status ON peephole_preview_queue")
    expect(sql).toContain(
      "IF OLD.status = 'leased' AND NEW.status <> 'leased' THEN",
    )
    expect(sql).toContain("NEW.singleflight_key := NULL")
    expect(sql).not.toMatch(/ALTER COLUMN|SET NOT NULL/i)
  })
})
