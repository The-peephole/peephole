import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"

import { observeNaturalCleanup, bundleFacts } from "./support/p5Diagnostics"
import { redactSecrets } from "./support/serverCrashHarness"
import {
  EvidenceLog,
  classifyReclaim,
  collectorFresh,
  diagnosticMetricLines,
  histogramCountDelta,
  seriesDelta,
  bucketQuantileUpperEdge,
  exactQuantile,
  formatEvidence,
  histogramOf,
  readHostTruth,
  parseWorkerLog,
  seriesValue,
} from "./support/p5RealHarness"

const TEXT = `# HELP x h
# TYPE x counter
peephole_a_total 3
peephole_b_total{result="ok",task="container"} 4
peephole_b_total{result="error",task="container"} 1
peephole_b_total_extra 9
peephole_h_seconds_bucket{result="failed",le="1"} 1
peephole_h_seconds_bucket{result="failed",le="5"} 4
peephole_h_seconds_bucket{result="failed",le="+Inf"} 5
peephole_h_seconds_sum{result="failed"} 12.5
peephole_h_seconds_count{result="failed"} 5
peephole_h_seconds_count{result="ready_hit"} 2
peephole_h_seconds_sum{result="ready_hit"} 0.5
`

describe("p5 harness pure helpers", () => {
  it("reads a series by exact name and labels, absent is undefined (never 0)", () => {
    expect(seriesValue(TEXT, "peephole_a_total")).toBe(3)
    expect(
      seriesValue(TEXT, "peephole_b_total", {
        result: "ok",
        task: "container",
      }),
    ).toBe(4)
    expect(seriesValue(TEXT, "peephole_b_total", { result: "error" })).toBe(1)
    expect(seriesValue(TEXT, "peephole_b_total")).toBeUndefined() // labelled series are not the bare name
    expect(seriesValue(TEXT, "peephole_missing")).toBeUndefined()
    expect(seriesValue(TEXT, "peephole_b_total_extra")).toBe(9) // a longer name is not a prefix match
    expect(seriesValue(TEXT, "peephole_b", { result: "ok" })).toBeUndefined()
  })
  it("reads histogram count and sum per label set", () => {
    expect(
      histogramOf(TEXT, "peephole_h_seconds", { result: "failed" }),
    ).toEqual({ count: 5, sumSeconds: 12.5 })
    expect(
      histogramOf(TEXT, "peephole_h_seconds", { result: "nope" }),
    ).toBeUndefined()
  })
  it("estimates a quantile as a bucket's upper edge (an estimate), and nothing without data", () => {
    expect(
      bucketQuantileUpperEdge(
        TEXT,
        "peephole_h_seconds",
        { result: "failed" },
        0.5,
      ),
    ).toBe(5)
    expect(
      bucketQuantileUpperEdge(
        TEXT,
        "peephole_h_seconds",
        { result: "failed" },
        0.1,
      ),
    ).toBe(1)
    expect(
      bucketQuantileUpperEdge(
        TEXT,
        "peephole_h_seconds",
        { result: "failed" },
        0.99,
      ),
    ).toBe(Infinity)
    expect(
      bucketQuantileUpperEdge(
        TEXT,
        "peephole_h_seconds",
        { result: "none" },
        0.5,
      ),
    ).toBeUndefined()
  })
  it("exact quantiles use nearest rank over finite values only", () => {
    expect(exactQuantile([5, 1, 3, 2, 4], 0.5)).toBe(3)
    expect(exactQuantile([5, 1, 3, 2, 4], 1)).toBe(5)
    expect(exactQuantile([Number.NaN], 0.5)).toBeUndefined()
    expect(exactQuantile([], 0.5)).toBeUndefined()
  })
  it("formats evidence so that no detail key or value can break the line", () => {
    const line = formatEvidence({
      phase: "P",
      check: "C",
      verdict: "PASS",
      detail: { "bad_key-with space": 1, ok: Number.NaN, text: "x" },
    })
    expect(line.startsWith("[p5-m5m6-evidence] {")).toBe(true)
    const parsed = JSON.parse(line.slice("[p5-m5m6-evidence] ".length)) as {
      detail: Record<string, unknown>
    }
    expect(parsed.detail).toEqual({ badkeywithspace: 1, ok: null, text: "x" })
    const log = new EvidenceLog(() => {
      throw new Error("stdout closed")
    })
    expect(() => log.add("P", "C", "FAIL")).not.toThrow()
    expect(log.count("FAIL")).toBe(1)
  })
  it("keeps only structured worker log lines", () => {
    const lines = [
      "[peephole] metrics listening",
      '{"schema":"peephole.worker-log.v1","event":"job_started","correlationId":"j1"}',
      "{not json",
      '{"schema":"other","event":"x"}',
    ]
    expect(parseWorkerLog(lines)).toEqual([
      {
        schema: "peephole.worker-log.v1",
        event: "job_started",
        correlationId: "j1",
      },
    ])
  })
})

const clean = {
  bundles: 0,
  retired: 0,
  allocating: 0,
  reservedBytes: 0,
  unreadableMarkers: 0,
  leases: 0,
}

describe("an unreadable marker is an unknown reservation, never 0", () => {
  it("readHostTruth reports null bytes and counts the bundle whose marker is missing, malformed or odd", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "p5-marker-"))
    try {
      const bundles = path.join(root, "bundles")
      const leases = path.join(root, "leases")
      await mkdir(bundles)
      await mkdir(leases)
      const ids = ["1", "2", "3", "4"].map((c) => c.repeat(32))
      for (const id of ids) await mkdir(path.join(bundles, `peephole-${id}`))
      await writeFile(
        path.join(bundles, `peephole-${ids[0]}`, ".peephole-sandbox.json"),
        JSON.stringify({ reservedOutsideBytes: 50 }),
      )
      // ids[1]: no marker at all; ids[2]: not JSON; ids[3]: the field is not a number
      await writeFile(
        path.join(bundles, `peephole-${ids[2]}`, ".peephole-sandbox.json"),
        "{not json",
      )
      await writeFile(
        path.join(bundles, `peephole-${ids[3]}`, ".peephole-sandbox.json"),
        JSON.stringify({ reservedOutsideBytes: "9" }),
      )
      const truth = await readHostTruth(bundles, leases)
      expect(truth).toMatchObject({
        bundles: 4,
        reservedBytes: null,
        unreadableMarkers: 3,
      })
      expect(classifyReclaim(truth).reasons).toContain("RESERVATION_UNKNOWN")
      expect(classifyReclaim(truth).clean).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe("classifyReclaim", () => {
  it("is clean only when nothing at all is left", () => {
    expect(classifyReclaim(clean)).toEqual({
      clean: true,
      unknown: false,
      reasons: [],
    })
  })
  it("names every kind of residue, including temporary directories and reserved bytes", () => {
    expect(classifyReclaim({ ...clean, bundles: 1 }).reasons).toEqual([
      "BUNDLES_LEFT",
    ])
    expect(classifyReclaim({ ...clean, retired: 1 }).reasons).toEqual([
      "RETIRED_LEFT",
    ])
    expect(classifyReclaim({ ...clean, allocating: 1 }).reasons).toEqual([
      "ALLOCATING_LEFT",
    ])
    expect(classifyReclaim({ ...clean, leases: 2 }).reasons).toEqual([
      "LEASES_LEFT",
    ])
    expect(classifyReclaim({ ...clean, reservedBytes: 7 }).reasons).toEqual([
      "RESERVED_BYTES_LEFT",
    ])
    expect(
      classifyReclaim({
        ...clean,
        bundles: 1,
        reservedBytes: null,
        unreadableMarkers: 1,
      }).reasons,
    ).toEqual(["BUNDLES_LEFT", "RESERVATION_UNKNOWN"])
  })
  it("an unreadable directory is unknown, not clean", () => {
    expect(classifyReclaim(null)).toEqual({
      clean: false,
      unknown: true,
      reasons: ["TRUTH_UNREADABLE"],
    })
    expect(
      classifyReclaim({ ...clean, reservedBytes: null, unreadableMarkers: 1 }),
    ).toMatchObject({ clean: false, unknown: true })
  })
})

describe("unknown exposition values are not 0", () => {
  const a =
    "peephole_x_total 5" +
    String.fromCharCode(10) +
    "peephole_h_seconds_count 2" +
    String.fromCharCode(10) +
    "peephole_h_seconds_sum 1" +
    String.fromCharCode(10)
  const b =
    "peephole_x_total 8" +
    String.fromCharCode(10) +
    "peephole_h_seconds_count 5" +
    String.fromCharCode(10) +
    "peephole_h_seconds_sum 4" +
    String.fromCharCode(10)
  it("deltas need both expositions and the series in both", () => {
    expect(seriesDelta(a, b, "peephole_x_total")).toBe(3)
    expect(seriesDelta(null, b, "peephole_x_total")).toBeUndefined()
    expect(seriesDelta(a, null, "peephole_x_total")).toBeUndefined()
    expect(seriesDelta(a, b, "peephole_missing_total")).toBeUndefined()
    expect(histogramCountDelta(a, b, "peephole_h_seconds")).toBe(3)
    expect(histogramCountDelta(a, "", "peephole_h_seconds")).toBeUndefined()
    expect(histogramCountDelta(null, b, "peephole_h_seconds")).toBeUndefined()
  })
  it("a real zero delta stays 0", () => {
    expect(seriesDelta(a, a, "peephole_x_total")).toBe(0)
  })
  it("collector freshness: absent series are unknown, a failed or old run is not fresh", () => {
    const text = (ok: number, age: number) =>
      'peephole_collector_last_run_ok{collector="host_sandbox"} ' +
      String(ok) +
      String.fromCharCode(10) +
      'peephole_collector_age_seconds{collector="host_sandbox"} ' +
      String(age) +
      String.fromCharCode(10)
    expect(collectorFresh(text(1, 10), "host_sandbox", 30)).toBe(true)
    expect(collectorFresh(text(1, 40), "host_sandbox", 30)).toBe(false)
    expect(collectorFresh(text(0, 10), "host_sandbox", 30)).toBe(false)
    expect(collectorFresh(text(1, 10), "host_network", 30)).toBeUndefined()
    expect(collectorFresh(null, "host_sandbox", 30)).toBeUndefined()
  })
  it("keeps only the diagnostic metric lines", () => {
    const text = [
      "# HELP x",
      "peephole_host_sandbox_allocations 1",
      "peephole_http_requests_total 5",
      "peephole_worker_cleanup_total 2",
    ].join(String.fromCharCode(10))
    expect(diagnosticMetricLines(text)).toEqual([
      "peephole_host_sandbox_allocations 1",
      "peephole_worker_cleanup_total 2",
    ])
    expect(diagnosticMetricLines(null)).toEqual([])
  })
})

describe("redaction of what a server writes to stderr", () => {
  it("removes given secrets, credential URLs and long hex tokens, and leaves ordinary text", () => {
    const url = "postgres://role:hunter2secret@127.0.0.1:5434/db"
    const line =
      "connect failed " +
      url +
      " token " +
      "ab".repeat(24) +
      " code ECONNREFUSED " +
      "s3cr3t-value"
    const out = redactSecrets(line, [url, "s3cr3t-value"])
    expect(out).not.toContain("hunter2secret")
    expect(out).not.toContain("s3cr3t-value")
    expect(out).not.toContain("abababab")
    expect(out).toContain("ECONNREFUSED")
    expect(redactSecrets("user:pw@host plain text", [])).toBe(
      "user:pw@host plain text",
    )
    expect(redactSecrets("mysql://u:p@h/db", [])).toBe(
      "mysql://[redacted]@h/db",
    )
  })
})

describe("diagnostics only read", () => {
  it("bundleFacts keeps fixed marker fields and reports a missing marker without throwing", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "p5-facts-"))
    try {
      await mkdir(path.join(root, "peephole-aaa"))
      await writeFile(
        path.join(root, "peephole-aaa", ".peephole-sandbox.json"),
        JSON.stringify({
          version: 1,
          allocationId: "id",
          bundlePath: "/b",
          imagePath: "/i",
          mountpoint: "/m",
          reservedOutsideBytes: 5,
          token: "must-not-appear",
        }),
      )
      await mkdir(path.join(root, "peephole-bbb"))
      const withMarker = await bundleFacts(root, "peephole-aaa")
      expect(withMarker.marker).toEqual({
        version: 1,
        allocationId: "id",
        bundlePath: "/b",
        imagePath: "/i",
        mountpoint: "/m",
        reservedOutsideBytes: 5,
      })
      expect(JSON.stringify(withMarker)).not.toContain("must-not-appear")
      const without = await bundleFacts(root, "peephole-bbb")
      expect(without.marker).toBeNull()
      expect(without.markerError).not.toBeNull()
      expect((await bundleFacts(root, "peephole-missing")).mtime).toBeNull()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it("observeNaturalCleanup stops as soon as the directories are clean and records when", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "p5-natural-"))
    try {
      const bundles = path.join(root, "bundles")
      const leases = path.join(root, "leases")
      await mkdir(bundles)
      await mkdir(leases)
      await mkdir(path.join(bundles, "peephole-" + "e".repeat(32)))
      let ticks = 0
      const observed = await observeNaturalCleanup(
        bundles,
        leases,
        10,
        (t) => t !== null && t.bundles === 0,
        async () => {
          ticks += 1
          if (ticks === 3)
            await rm(path.join(bundles, "peephole-" + "e".repeat(32)), {
              recursive: true,
            })
        },
      )
      expect(observed.firstSeenClean).toBe(true)
      expect(observed.timeline.map((x) => x.bundles)).toEqual([1, 1, 1, 0])
      const never = await observeNaturalCleanup(
        bundles,
        leases,
        3,
        () => false,
        async () => undefined,
      )
      expect(never.firstSeenClean).toBe(false)
      expect(never.timeline).toHaveLength(3)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
