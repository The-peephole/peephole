import { describe, expect, it } from "vitest"

import {
  EvidenceLog,
  bucketQuantileUpperEdge,
  exactQuantile,
  formatEvidence,
  histogramOf,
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
