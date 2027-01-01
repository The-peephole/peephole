/**
 * Pure parts of the P5 pilot and diagnostic runs: which modes exist, which scenarios a mode runs, and how the
 * worker log of a scenario is read per job (timeline, allocation <-> cleanup correspondence, overlap of builds).
 * Covered by portable tests (tests/p5Pilot.test.ts).
 */

export const PILOT_MODES = [
  "pilot",
  "diag-r2",
  "diag-seq",
  "w2-start",
  "d4-w2-r2",
  "baseline-w2",
  "control-w2",
] as const
export type PilotMode = (typeof PILOT_MODES)[number]

/** An unset value is the default; anything else must be an exact, registered mode: a typo never becomes a full run. */
export function resolvePilotMode(value: string | undefined): PilotMode {
  if (value === undefined) return "pilot"
  const found = PILOT_MODES.find((mode) => mode === value)
  if (found === undefined)
    throw new Error(
      `PEEPHOLE_P5_PILOT_MODE "${value.slice(0, 40)}" is not one of: ${PILOT_MODES.join(", ")}`,
    )
  return found
}

export interface Scenario {
  readonly name: string
  readonly requests: number
  /** Number of distinct cache keys the requests are spread over (1 = all identical). */
  readonly keys: number
  readonly keyGroup: string
  readonly cache: "cold" | "warm"
}
export interface Stage {
  /** Set by the official baseline: which independent repetition of its scenario this stage is. */
  readonly repetition?: number
  readonly workers: number
  readonly scenarios: readonly Scenario[]
}

const R1_COLD: Scenario = {
  name: "same-R1-cold",
  requests: 1,
  keys: 1,
  keyGroup: "w1-a",
  cache: "cold",
}
// the SAME key group as the cold run: this is the cache hit the worker finds
const R1_WARM: Scenario = {
  name: "same-R1-warm",
  requests: 1,
  keys: 1,
  keyGroup: "w1-a",
  cache: "warm",
}
// a NEW key group: cold again
const R2_COLD_W1: Scenario = {
  name: "same-R2-cold",
  requests: 2,
  keys: 1,
  keyGroup: "w1-b",
  cache: "cold",
}

export const FULL_PLAN: readonly Stage[] = [
  {
    workers: 1,
    scenarios: [
      R1_COLD,
      R1_WARM,
      R2_COLD_W1,
      {
        name: "same-R6-cold",
        requests: 6,
        keys: 1,
        keyGroup: "w1-c",
        cache: "cold",
      },
      {
        name: "diff-R2-cold",
        requests: 2,
        keys: 2,
        keyGroup: "w1-d",
        cache: "cold",
      },
    ],
  },
  {
    workers: 2,
    scenarios: [
      {
        name: "same-R2-cold",
        requests: 2,
        keys: 1,
        keyGroup: "w2-b",
        cache: "cold",
      },
      {
        name: "same-R6-cold",
        requests: 6,
        keys: 1,
        keyGroup: "w2-c",
        cache: "cold",
      },
      {
        name: "diff-R2-cold",
        requests: 2,
        keys: 2,
        keyGroup: "w2-d",
        cache: "cold",
      },
    ],
  },
]

/** Scenarios of the official W=2 baseline: same key R=2, same key R=6, different keys R=2, all cold. */
const BASELINE_SCENARIOS: readonly Omit<Scenario, "keyGroup">[] = [
  { name: "A-same-R2-cold", requests: 2, keys: 1, cache: "cold" },
  { name: "B-same-R6-cold", requests: 6, keys: 1, cache: "cold" },
  { name: "C-diff-R2-cold", requests: 2, keys: 2, cache: "cold" },
]
export const BASELINE_REPETITIONS = 5

/**
 * One fresh server per repetition, repetitions interleaved A,B,C,A,B,C,... so that a slow drift of the host
 * does not fall on one scenario. Every stage has its own key group, so every run is cold.
 */
export function baselinePlan(
  repetitions = BASELINE_REPETITIONS,
): readonly Stage[] {
  const stages: Stage[] = []
  for (let repetition = 1; repetition <= repetitions; repetition += 1)
    for (const base of BASELINE_SCENARIOS)
      stages.push({
        repetition,
        workers: 2,
        scenarios: [
          {
            ...base,
            keyGroup: `bl-${base.name.slice(0, 1).toLowerCase()}-r${String(repetition)}`,
          },
        ],
      })
  return stages
}

export function planFor(mode: PilotMode): readonly Stage[] {
  switch (mode) {
    case "baseline-w2":
      return baselinePlan()
    case "control-w2":
      // one repetition of A, B, C (the OFF control group of the after-Singleflight comparison)
      return baselinePlan(1)
    case "pilot":
      return FULL_PLAN
    case "diag-r2":
      return [{ workers: 1, scenarios: [R2_COLD_W1] }]
    case "diag-seq":
      return [{ workers: 1, scenarios: [R1_COLD, R1_WARM, R2_COLD_W1] }]
    case "w2-start":
      return [{ workers: 2, scenarios: [] }]
    case "d4-w2-r2":
      return [
        {
          workers: 2,
          scenarios: [
            {
              name: "same-R2-cold",
              requests: 2,
              keys: 1,
              keyGroup: "w2-b",
              cache: "cold",
            },
          ],
        },
      ]
  }
}

// ------------------------------------------------------------ worker log, per job

export interface StampedLogLine {
  readonly atMs: number
  readonly event: string
  readonly correlationId?: string
  readonly phase?: string
  readonly outcome?: string
  readonly result?: string
  readonly errorCode?: string
  readonly durationMs?: number
}

export interface JobTimeline {
  readonly jobId: string
  readonly startedAtMs: number | null
  readonly cacheResult: string | null
  readonly allocatedAtMs: number | null
  readonly buildStartMs: number | null
  readonly buildEndMs: number | null
  readonly buildOutcome: string | null
  readonly completedAtMs: number | null
  readonly failedAtMs: number | null
  readonly cleanupAtMs: number | null
  readonly cleanupOutcome: string | null
  readonly allocations: number
  readonly cleanups: number
}

/** One job's events. A time that was never logged is null (unknown), never 0. */
export function timelineOf(
  jobId: string,
  lines: readonly StampedLogLine[],
): JobTimeline {
  const mine = lines.filter((l) => l.correlationId === jobId)
  const first = (event: string) => mine.find((l) => l.event === event)
  const build = mine.find(
    (l) => l.event === "phase_finished" && l.phase === "build",
  )
  const cleanup = first("cleanup_finished")
  const buildEnd = build?.atMs ?? null
  return {
    jobId,
    startedAtMs: first("job_started")?.atMs ?? null,
    cacheResult: first("cache_recheck")?.result ?? null,
    allocatedAtMs: first("sandbox_allocated")?.atMs ?? null,
    buildStartMs:
      build && typeof build.durationMs === "number" && buildEnd !== null
        ? buildEnd - build.durationMs
        : null,
    buildEndMs: buildEnd,
    buildOutcome: build?.outcome ?? null,
    completedAtMs: first("job_completed")?.atMs ?? null,
    failedAtMs: first("job_failed")?.atMs ?? null,
    cleanupAtMs: cleanup?.atMs ?? null,
    cleanupOutcome: cleanup?.outcome ?? null,
    allocations: mine.filter((l) => l.event === "sandbox_allocated").length,
    cleanups: mine.filter((l) => l.event === "cleanup_finished").length,
  }
}

/** Every job that allocated a sandbox has exactly one cleanup event, and no job has a cleanup without an allocation. */
export function correspondence(timelines: readonly JobTimeline[]): {
  readonly ok: boolean
  readonly problems: readonly string[]
} {
  const problems: string[] = []
  for (const t of timelines) {
    if (t.allocations !== t.cleanups)
      problems.push(
        `${t.jobId.slice(0, 8)} allocations=${String(t.allocations)} cleanups=${String(t.cleanups)}`,
      )
    if (t.cleanupOutcome === "failed")
      problems.push(`${t.jobId.slice(0, 8)} cleanup failed`)
  }
  return { ok: problems.length === 0, problems }
}

/**
 * Whether two or more builds ran at the same time, from their logged ends and durations (the arrival time of a
 * log line has a small error: the result is false/true only when every build interval is known). Fewer than two
 * builds, or an unknown interval, is "unknown" (not false).
 */
export function buildsOverlap(
  timelines: readonly JobTimeline[],
): "yes" | "no" | "unknown" {
  const built = timelines.filter((t) => t.buildOutcome !== null)
  if (built.length < 2) return "unknown"
  const intervals = built.map((t) => [t.buildStartMs, t.buildEndMs] as const)
  if (intervals.some(([s, e]) => s === null || e === null)) return "unknown"
  const starts = intervals.map(([s]) => s as number)
  const ends = intervals.map(([, e]) => e as number)
  return Math.max(...starts) < Math.min(...ends) ? "yes" : "no"
}

/** How long the builds overlapped, in ms (0 when they did not), or null when unknown. */
export function overlapMs(timelines: readonly JobTimeline[]): number | null {
  const state = buildsOverlap(timelines)
  if (state === "unknown") return null
  if (state === "no") return 0
  const built = timelines.filter((t) => t.buildOutcome !== null)
  const starts = built.map((t) => t.buildStartMs as number)
  const ends = built.map((t) => t.buildEndMs as number)
  return Math.min(...ends) - Math.max(...starts)
}
