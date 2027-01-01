import { describe, expect, it } from "vitest"

import { InMemoryPreviewArtifactCache } from "../services/preview-api/inMemoryAdapters"
import { PostgresPreviewArtifactCache } from "../services/preview-api/postgres/artifactCache"
import type {
  PostgresDatabase,
  SqlResult,
} from "../services/preview-api/postgres/database"

const KEY = "a".repeat(64)
const NOW = new Date("2027-01-01T00:00:00.000Z")
const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000)

describe("artifact cache put never replaces a newer entry with an older one (in memory)", () => {
  it("the later build wins, whatever the order of the puts", async () => {
    const cache = new InMemoryPreviewArtifactCache()
    await cache.put(KEY, "artifact-new", at(60))
    await cache.put(KEY, "artifact-stale", at(30)) // a build that finished earlier but published late
    expect(await cache.get(KEY, NOW)).toMatchObject({
      artifactId: "artifact-new",
    })
    expect((await cache.get(KEY, NOW))?.expiresAt.getTime()).toBe(
      at(60).getTime(),
    )
  })
  it("an entry that expires at the same time or later replaces the existing one", async () => {
    const cache = new InMemoryPreviewArtifactCache()
    await cache.put(KEY, "first", at(30))
    await cache.put(KEY, "same", at(30))
    expect(await cache.get(KEY, NOW)).toMatchObject({ artifactId: "same" })
    await cache.put(KEY, "later", at(90))
    expect(await cache.get(KEY, NOW)).toMatchObject({ artifactId: "later" })
  })
  it("an expired entry is replaced by any new one, and a first put stores", async () => {
    const cache = new InMemoryPreviewArtifactCache()
    await cache.put(KEY, "old", at(-10))
    await cache.put(KEY, "fresh", at(5))
    expect(await cache.get(KEY, NOW)).toMatchObject({ artifactId: "fresh" })
    const other = new InMemoryPreviewArtifactCache()
    await other.put(KEY, "only", at(1))
    expect(await other.get(KEY, NOW)).toMatchObject({ artifactId: "only" })
  })
})

class Recording implements PostgresDatabase {
  readonly queries: Array<{ text: string; values?: readonly unknown[] }> = []
  async query<R extends Record<string, unknown>>(
    text: string,
    values?: readonly unknown[],
  ): Promise<SqlResult<R>> {
    this.queries.push({ text, values })
    return { rows: [], rowCount: 0 } as SqlResult<R>
  }
  async transaction<T>(
    operation: (client: Recording) => Promise<T>,
  ): Promise<T> {
    return operation(this)
  }
  async ping(): Promise<boolean> {
    return true
  }
  async close(): Promise<void> {}
}

describe("PostgreSQL put is one conditional statement", () => {
  it("replaces only when the existing entry expires no later than the new one, with no separate read", async () => {
    const database = new Recording()
    await new PostgresPreviewArtifactCache(database).put(
      KEY,
      "artifact",
      at(60),
    )
    expect(database.queries).toHaveLength(1)
    const text = database.queries[0]?.text ?? ""
    expect(text).toContain("ON CONFLICT (cache_key) DO UPDATE")
    expect(text).toContain(
      "WHERE peephole_preview_artifacts.expires_at <= EXCLUDED.expires_at",
    )
    expect(text).not.toMatch(/SELECT/)
    expect(database.queries[0]?.values).toEqual([KEY, "artifact", at(60)])
  })
})
