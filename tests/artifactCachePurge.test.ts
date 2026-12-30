import { describe, expect, it, vi } from "vitest"

import {
  DEFAULT_CACHE_PURGE_GRACE_MS,
  purgeExpiredPreviewArtifacts,
  runArtifactCachePurge,
} from "../services/preview-api/postgres/artifactCache"

const NOW = new Date("2026-12-31T12:00:00.000Z")

function fakeCache(deletedPerCall: number[]) {
  const calls: Array<{ cutoff: Date; limit: number }> = []
  const queue = [...deletedPerCall]
  return {
    calls,
    deleteExpiredBatch: vi.fn(async (cutoff: Date, limit: number) => {
      calls.push({ cutoff, limit })
      return queue.shift() ?? 0
    }),
  }
}

describe("purgeExpiredPreviewArtifacts", () => {
  it("uses a cutoff one grace period in the past", async () => {
    const cache = fakeCache([0])
    await purgeExpiredPreviewArtifacts(cache, { now: () => NOW })
    expect(cache.calls[0]?.cutoff.getTime()).toBe(
      NOW.getTime() - DEFAULT_CACHE_PURGE_GRACE_MS,
    )
    const custom = fakeCache([0])
    await purgeExpiredPreviewArtifacts(custom, {
      now: () => NOW,
      graceMs: 0,
    })
    expect(custom.calls[0]?.cutoff.getTime()).toBe(NOW.getTime())
  })

  it("stops at the first partial batch", async () => {
    const cache = fakeCache([5, 5, 3, 5])
    const total = await purgeExpiredPreviewArtifacts(cache, {
      now: () => NOW,
      batchSize: 5,
    })
    expect(total).toBe(13)
    expect(cache.deleteExpiredBatch).toHaveBeenCalledTimes(3)
  })

  it("never runs more than maxBatches statements per call", async () => {
    const cache = fakeCache(Array.from({ length: 50 }, () => 10))
    const total = await purgeExpiredPreviewArtifacts(cache, {
      now: () => NOW,
      batchSize: 10,
      maxBatches: 4,
    })
    expect(total).toBe(40)
    expect(cache.deleteExpiredBatch).toHaveBeenCalledTimes(4)
  })

  it("replaces invalid options by safe defaults", async () => {
    const cache = fakeCache([0])
    await purgeExpiredPreviewArtifacts(cache, {
      now: () => NOW,
      graceMs: -1,
      batchSize: 0,
      maxBatches: Number.NaN,
    })
    expect(cache.calls[0]?.limit).toBe(500)
    expect(cache.calls[0]?.cutoff.getTime()).toBe(
      NOW.getTime() - DEFAULT_CACHE_PURGE_GRACE_MS,
    )
  })

  it("propagates a database failure so the caller can log it", async () => {
    const cache = {
      deleteExpiredBatch: vi.fn(async () => {
        throw new Error("connection lost")
      }),
    }
    await expect(purgeExpiredPreviewArtifacts(cache)).rejects.toThrow(
      "connection lost",
    )
  })
})

describe("runArtifactCachePurge", () => {
  it("logs only a short error code, never the original error", async () => {
    const secretMessage =
      "connect failed postgres://svc:hunter2@db.internal:5432/peephole (SELECT 1)"
    const error = Object.assign(new Error(secretMessage), {
      code: "ECONNREFUSED",
      stack: `Error: ${secretMessage}
    at /srv/app/x.js:1`,
    })
    const lines: string[] = []
    const deleted = await runArtifactCachePurge(
      {
        deleteExpiredBatch: async () => {
          throw error
        },
      },
      (line) => lines.push(line),
    )
    expect(deleted).toBe(0)
    expect(lines).toEqual([
      "[peephole] artifact cache purge failed (code=ECONNREFUSED); will retry",
    ])
    expect(lines.join("")).not.toMatch(/hunter2|postgres:|SELECT|srv.app/)
  })

  it("reports UNKNOWN for anything that is not a short code and survives odd throws", async () => {
    for (const thrown of [
      new Error("plain"),
      "string",
      null,
      { code: "has spaces and a password=abc" },
      { code: 42 },
      {
        get code(): string {
          throw new Error("boom")
        },
      },
    ]) {
      const lines: string[] = []
      await expect(
        runArtifactCachePurge(
          {
            deleteExpiredBatch: async () => {
              throw thrown
            },
          },
          (line) => lines.push(line),
        ),
      ).resolves.toBe(0)
      expect(lines).toEqual([
        "[peephole] artifact cache purge failed (code=UNKNOWN); will retry",
      ])
    }
  })

  it("does not throw when the logger itself fails, and returns the count on success", async () => {
    await expect(
      runArtifactCachePurge(
        {
          deleteExpiredBatch: async () => {
            throw new Error("x")
          },
        },
        () => {
          throw new Error("log sink down")
        },
      ),
    ).resolves.toBe(0)
    await expect(
      runArtifactCachePurge({ deleteExpiredBatch: async () => 3 }, () => {
        throw new Error("must not be called")
      }),
    ).resolves.toBe(3)
  })
})
