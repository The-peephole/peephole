import { describe, expect, it } from "vitest"

import {
  BASELINE_REPETITIONS,
  baselinePlan,
  FULL_PLAN,
  PILOT_MODES,
  buildsOverlap,
  correspondence,
  overlapMs,
  planFor,
  resolvePilotMode,
  timelineOf,
  type StampedLogLine,
} from "./support/p5Pilot"

describe("pilot modes", () => {
  it("an unset value is the default, a registered value is accepted exactly", () => {
    expect(resolvePilotMode(undefined)).toBe("pilot")
    for (const mode of PILOT_MODES) expect(resolvePilotMode(mode)).toBe(mode)
  })
  it("a typo, a different case, a prefix or an empty string never becomes a run", () => {
    for (const bad of [
      "",
      "Pilot",
      "pilot ",
      "diag",
      "diag-seq2",
      "d4",
      "w2",
      "all",
      "diag-r2;pilot",
    ])
      expect(() => resolvePilotMode(bad)).toThrow(/not one of/)
  })
  it("plans: the diagnostics are small and the full plan is only the full mode", () => {
    expect(planFor("pilot")).toBe(FULL_PLAN)
    expect(planFor("diag-r2")).toEqual([
      {
        workers: 1,
        scenarios: [
          expect.objectContaining({
            name: "same-R2-cold",
            requests: 2,
            keyGroup: "w1-b",
          }),
        ],
      },
    ])
    const seq = planFor("diag-seq")
    expect(seq).toHaveLength(1)
    expect(seq[0]?.workers).toBe(1)
    const names = seq[0]?.scenarios.map(
      (s) => `${s.name}:${String(s.requests)}:${s.keyGroup}`,
    )
    // R1 cold and R1 warm share one cache key, R2 cold has a new one
    expect(names).toEqual([
      "same-R1-cold:1:w1-a",
      "same-R1-warm:1:w1-a",
      "same-R2-cold:2:w1-b",
    ])
    expect(planFor("w2-start")).toEqual([{ workers: 2, scenarios: [] }])
    const d4 = planFor("d4-w2-r2")
    expect(d4).toHaveLength(1)
    expect(d4[0]?.workers).toBe(2)
    expect(d4[0]?.scenarios).toHaveLength(1)
    expect(d4[0]?.scenarios[0]).toMatchObject({ requests: 2, keys: 1 })
  })
  it("the sequence of the full plan starts with the same three scenarios as diag-seq", () => {
    expect(FULL_PLAN[0]?.scenarios.slice(0, 3)).toEqual(
      planFor("diag-seq")[0]?.scenarios,
    )
  })
})

const line = (
  jobId: string,
  atMs: number,
  event: string,
  extra: Partial<StampedLogLine> = {},
): StampedLogLine => ({
  atMs,
  event,
  correlationId: jobId,
  ...extra,
})

const concurrent: StampedLogLine[] = [
  line("aaaaaaaa-1", 100, "job_started"),
  line("aaaaaaaa-1", 120, "cache_recheck", { result: "miss" }),
  line("aaaaaaaa-1", 300, "sandbox_allocated"),
  line("aaaaaaaa-1", 9000, "phase_finished", {
    phase: "build",
    outcome: "ok",
    durationMs: 5000,
  }),
  line("aaaaaaaa-1", 9100, "job_completed"),
  line("aaaaaaaa-1", 9500, "cleanup_finished", { outcome: "ok" }),
  line("bbbbbbbb-2", 110, "job_started"),
  line("bbbbbbbb-2", 330, "sandbox_allocated"),
  line("bbbbbbbb-2", 9600, "phase_finished", {
    phase: "build",
    outcome: "ok",
    durationMs: 5500,
  }),
  line("bbbbbbbb-2", 9700, "job_completed"),
  line("bbbbbbbb-2", 9900, "cleanup_finished", { outcome: "ok" }),
]

describe("per-job reading of the worker log", () => {
  it("builds each job's timeline from its own events only", () => {
    const a = timelineOf("aaaaaaaa-1", concurrent)
    expect(a).toMatchObject({
      startedAtMs: 100,
      cacheResult: "miss",
      allocatedAtMs: 300,
      buildStartMs: 4000,
      buildEndMs: 9000,
      cleanupAtMs: 9500,
      allocations: 1,
      cleanups: 1,
    })
    const none = timelineOf("cccccccc-3", concurrent)
    expect(none).toMatchObject({
      startedAtMs: null,
      buildStartMs: null,
      cleanupAtMs: null,
      allocations: 0,
      cleanups: 0,
    })
  })
  it("two builds with intersecting intervals overlap, and for how long", () => {
    const t = ["aaaaaaaa-1", "bbbbbbbb-2"].map((id) =>
      timelineOf(id, concurrent),
    )
    expect(buildsOverlap(t)).toBe("yes")
    // 4000-9000 and 4100-9600 overlap on 4100-9000
    expect(overlapMs(t)).toBe(4900)
  })
  it("serial builds do not overlap, and a single or unknown build is unknown, not 'no'", () => {
    const serial: StampedLogLine[] = [
      line("a", 10_000, "phase_finished", {
        phase: "build",
        outcome: "ok",
        durationMs: 5000,
      }),
      line("b", 20_000, "phase_finished", {
        phase: "build",
        outcome: "ok",
        durationMs: 5000,
      }),
    ]
    const t = ["a", "b"].map((id) => timelineOf(id, serial))
    expect(buildsOverlap(t)).toBe("no")
    expect(overlapMs(t)).toBe(0)
    expect(buildsOverlap([timelineOf("a", serial)])).toBe("unknown")
    expect(overlapMs([timelineOf("a", serial)])).toBeNull()
    const noDuration = [
      line("a", 10_000, "phase_finished", { phase: "build", outcome: "ok" }),
      serial[1] as StampedLogLine,
    ]
    expect(
      buildsOverlap(["a", "b"].map((id) => timelineOf(id, noDuration))),
    ).toBe("unknown")
  })
  it("every allocation needs its own cleanup event; a missing, extra or failed one is named", () => {
    const ok = ["aaaaaaaa-1", "bbbbbbbb-2"].map((id) =>
      timelineOf(id, concurrent),
    )
    expect(correspondence(ok)).toEqual({ ok: true, problems: [] })
    const missing = concurrent.filter(
      (l) =>
        !(l.correlationId === "bbbbbbbb-2" && l.event === "cleanup_finished"),
    )
    const r1 = correspondence(
      ["aaaaaaaa-1", "bbbbbbbb-2"].map((id) => timelineOf(id, missing)),
    )
    expect(r1.ok).toBe(false)
    expect(r1.problems[0]).toContain("bbbbbbbb")
    // one job's cleanup cannot stand in for another's: swapping the count between jobs is still a mismatch
    const swapped = concurrent.map((l) =>
      l.correlationId === "bbbbbbbb-2" && l.event === "cleanup_finished"
        ? { ...l, correlationId: "aaaaaaaa-1" }
        : l,
    )
    expect(
      correspondence(
        ["aaaaaaaa-1", "bbbbbbbb-2"].map((id) => timelineOf(id, swapped)),
      ).ok,
    ).toBe(false)
    const failed = concurrent.map((l) =>
      l.event === "cleanup_finished" && l.correlationId === "aaaaaaaa-1"
        ? { ...l, outcome: "failed" }
        : l,
    )
    expect(
      correspondence(
        ["aaaaaaaa-1"].map((id) => timelineOf(id, failed)),
      ).problems.join(" "),
    ).toContain("cleanup failed")
  })
  it("a job that reused the cache has no allocation and no cleanup, which is consistent", () => {
    const reuse: StampedLogLine[] = [
      line("r", 5, "job_started"),
      line("r", 6, "cache_recheck", { result: "reused" }),
      line("r", 7, "job_completed"),
    ]
    const t = timelineOf("r", reuse)
    expect(t).toMatchObject({
      cacheResult: "reused",
      allocations: 0,
      cleanups: 0,
    })
    expect(correspondence([t]).ok).toBe(true)
  })
})

describe("the control plan", () => {
  it("is one repetition of A, B and C on fresh servers with W=2", () => {
    const plan = planFor("control-w2")
    expect(plan.map((stage) => stage.scenarios[0]?.name)).toEqual([
      "A-same-R2-cold",
      "B-same-R6-cold",
      "C-diff-R2-cold",
    ])
    expect(
      plan.every((stage) => stage.workers === 2 && stage.repetition === 1),
    ).toBe(true)
  })
})

describe("the official baseline plan", () => {
  it("is 3 scenarios x 5 repetitions = 15 stages, each on a fresh server with W=2, interleaved A,B,C", () => {
    const plan = baselinePlan()
    expect(BASELINE_REPETITIONS).toBe(5)
    expect(plan).toHaveLength(15)
    expect(plan.every((s) => s.workers === 2 && s.scenarios.length === 1)).toBe(
      true,
    )
    expect(
      plan.map(
        (s) =>
          `${String(s.repetition)}${s.scenarios[0]?.name.slice(0, 1) ?? "?"}`,
      ),
    ).toEqual([
      "1A",
      "1B",
      "1C",
      "2A",
      "2B",
      "2C",
      "3A",
      "3B",
      "3C",
      "4A",
      "4B",
      "4C",
      "5A",
      "5B",
      "5C",
    ])
    expect(planFor("baseline-w2")).toEqual(plan)
  })
  it("A and B use one cache key, C two; R is 2, 6, 2; every stage has its own key group so it is cold", () => {
    const plan = baselinePlan()
    const byName = (n: string) =>
      plan
        .filter((s) => s.scenarios[0]?.name.startsWith(n))
        .map((s) => s.scenarios[0])
    expect(byName("A").every((s) => s?.requests === 2 && s.keys === 1)).toBe(
      true,
    )
    expect(byName("B").every((s) => s?.requests === 6 && s.keys === 1)).toBe(
      true,
    )
    expect(byName("C").every((s) => s?.requests === 2 && s.keys === 2)).toBe(
      true,
    )
    const groups = plan.map((s) => s.scenarios[0]?.keyGroup)
    expect(new Set(groups).size).toBe(15)
    expect(plan.every((s) => s.scenarios[0]?.cache === "cold")).toBe(true)
  })
  it("no baseline mode scenario exceeds R=6 or W=2", () => {
    for (const stage of baselinePlan()) {
      expect(stage.workers).toBeLessThanOrEqual(2)
      for (const sc of stage.scenarios)
        expect(sc.requests).toBeLessThanOrEqual(6)
    }
  })
})
