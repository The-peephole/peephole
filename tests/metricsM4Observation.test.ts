import { afterEach, describe, expect, it } from "vitest"

import { composeMetricsRuntime } from "../services/observability/metricsRuntime"
import type { MetricsRuntime } from "../services/observability/metricsRuntime"
import { SHARED_STATE_STATEMENTS } from "../services/observability/sharedStateCollector"
import type { SharedStateReader } from "../services/observability/sharedStateCollector"
import { ReadinessProbe } from "../services/production/readiness"
import { WorkerLoopActivityTracker } from "../services/shared/workerActivity"
import { createWorkerMetrics } from "../services/preview-worker/workerMetrics"
import {
  classifyCollectorSessions,
  classifyCollectorsFresh,
  classifyEmptyDatabaseZeros,
  classifyOutageDuring,
  classifyOutageRecovery,
  classifyOutageSafety,
  classifyProcessResources,
  classifyReadinessMirror,
  classifyWorkerLoops,
  parseSeries,
  sampleFromExposition,
  type OutageSample,
  type Series,
} from "./support/metricsM4Observation"
import { formatObservation } from "./support/metricsObservation"
import { freeLoopbackPort } from "./support/serverCrashHarness"

const runtimes: MetricsRuntime[] = []
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((r) => r.stop()))
})
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const empty = {
  queued: "0",
  delayed: "0",
  leased: "0",
  expired: "0",
  oldest_age: 0,
}
const reader: SharedStateReader = {
  transaction: async (operation) =>
    operation({
      query: async (text: string) => {
        const rows =
          text === SHARED_STATE_STATEMENTS.staticQueue ||
          text === SHARED_STATE_STATEMENTS.fullstackQueue
            ? [empty]
            : text === SHARED_STATE_STATEMENTS.duplicates ||
                text === SHARED_STATE_STATEMENTS.executingDuplicates
              ? [{ duplicate_jobs: "0", duplicate_keys: "0" }]
              : text === SHARED_STATE_STATEMENTS.perRequester
                ? [{ max_active: "0" }]
                : text === SHARED_STATE_STATEMENTS.artifactCache
                  ? [{ live: "0", expired: "0" }]
                  : []
        return { rows: rows as never[], rowCount: rows.length }
      },
    }),
}

/** The same shape as production: an empty database, a ready probe, all loops idle. */
async function liveExposition(): Promise<{ series: Series; text: string }> {
  const port = await freeLoopbackPort()
  const idle = () => {
    const t = new WorkerLoopActivityTracker()
    t.polling(1_000)
    return t
  }
  const probe = new ReadinessProbe({
    checks: READINESS.map((name) => ({ name, run: () => true })),
    log: () => undefined,
    cacheMs: 1, // re-evaluated whenever /readyz would be polled: the test polls it in the loop below
  })
  await probe.isReady()
  const runtime = composeMetricsRuntime({
    env: {
      PEEPHOLE_METRICS: "1",
      PEEPHOLE_METRICS_PORT: String(port),
    } as NodeJS.ProcessEnv,
    otherPorts: [],
    workerMetrics: createWorkerMetrics(),
    version: () => "0.3.1",
    log: () => undefined,
    collectors: {
      database: reader,
      readiness: probe,
      workerLoops: {
        static: [idle(), idle()],
        backend: [idle()],
        fullstack: [idle()],
      },
      intervalMs: 100,
      timeoutMs: 50,
    },
  })
  runtimes.push(runtime)
  await runtime.start()
  let text = ""
  for (let i = 0; i < 60; i += 1) {
    await probe.isReady() // keeps the results younger than the (test-sized) 400 ms limit
    text = await (
      await fetch(`http://127.0.0.1:${String(port)}/metrics`)
    ).text()
    if (
      text.includes(
        'peephole_collector_runs_total{collector="readiness",result="ok"} 1',
      ) &&
      text.includes('peephole_event_loop_delay_seconds{quantile="max"}')
    )
      break
    await sleep(50)
  }
  const series = parseSeries(text)
  if (series === null) throw new Error("not an exposition")
  return { series, text }
}
const READINESS = [
  "database",
  "disk",
  "workers.static",
  "workers.backend",
  "workers.fullstack",
  "maintenance",
]

describe("M4 observation classifiers against the real runtime", () => {
  it("accept an empty database, idle loops, a fresh process and a matching readiness mirror", async () => {
    const { series } = await liveExposition()
    expect(classifyEmptyDatabaseZeros(series)).toMatchObject({
      verdict: "PASS",
      detail: { series: 20 },
    })
    expect(classifyWorkerLoops(series)).toMatchObject({
      verdict: "PASS",
      detail: { staticLoops: 2, backendLoops: 1, fullstackLoops: 1 },
    })
    expect(
      classifyReadinessMirror(
        series,
        Object.fromEntries(READINESS.map((c) => [c, 1])) as never,
      ),
    ).toMatchObject({ verdict: "PASS" })
    const rss = series.get("peephole_process_resident_memory_bytes") ?? 0
    const process = classifyProcessResources(series, {
      rssBeforeBytes: rss,
      rssAfterBytes: rss,
      secondsSinceSpawn: series.get("peephole_process_uptime_seconds") ?? 0,
    })
    expect(process.code).toBe("PROCESS_RESOURCES_WITHIN_TOLERANCE")
    // freshness uses 15 s collector intervals in production; the test runtime runs at 100 ms, so the
    // stamp check (wall clock minus age) is what is exercised here
    const fresh = classifyCollectorsFresh(series, Math.floor(Date.now() / 1000))
    expect(fresh.verdict).toBe("PASS")
  })

  it("an unknown is not accepted as a zero: a missing series fails the empty-database check", async () => {
    const { series } = await liveExposition()
    const without = new Map(series)
    without.delete("peephole_shared_artifact_cache_entries")
    expect(classifyEmptyDatabaseZeros(without)).toMatchObject({
      verdict: "FAIL",
      code: "EMPTY_DB_SERIES_MISSING",
    })
    const nonZero = new Map(series)
    nonZero.set(
      'peephole_shared_queue_depth{family="static",state="queued"}',
      1,
    )
    expect(classifyEmptyDatabaseZeros(nonZero)).toMatchObject({
      verdict: "FAIL",
      code: "EMPTY_DB_NOT_ZERO",
    })
    const backend = new Map(series)
    backend.set(
      'peephole_shared_queue_depth{family="backend",state="queued"}',
      0,
    )
    expect(classifyEmptyDatabaseZeros(backend)).toMatchObject({
      verdict: "FAIL",
      code: "BACKEND_QUEUE_SERIES_PRESENT",
    })
  })

  it("loops, mirror, process and freshness reject what is wrong", async () => {
    const { series } = await liveExposition()
    const busy = new Map(series)
    busy.set('peephole_worker_loops{family="static",state="idle"}', 1)
    busy.set('peephole_worker_loops{family="static",state="busy"}', 1)
    expect(classifyWorkerLoops(busy).code).toBe("WORKER_LOOPS_NOT_ALL_IDLE")
    const mirror = Object.fromEntries(READINESS.map((c) => [c, 1]))
    expect(
      classifyReadinessMirror(series, { ...mirror, disk: 0 } as never).code,
    ).toBe("READINESS_MIRROR_MISMATCH")
    const missing = new Map(series)
    missing.delete('peephole_readiness_check_ok{check="disk"}')
    expect(classifyReadinessMirror(missing, mirror as never).code).toBe(
      "READINESS_MIRROR_CHECK_MISSING",
    )
    const rss = series.get("peephole_process_resident_memory_bytes") ?? 0
    const base = {
      rssBeforeBytes: rss,
      rssAfterBytes: rss,
      secondsSinceSpawn: series.get("peephole_process_uptime_seconds") ?? 0,
    }
    expect(
      classifyProcessResources(series, {
        ...base,
        rssBeforeBytes: rss * 3,
        rssAfterBytes: rss * 3,
      }).code,
    ).toBe("PROCESS_RSS_OUT_OF_TOLERANCE")
    expect(
      classifyProcessResources(series, {
        ...base,
        secondsSinceSpawn: base.secondsSinceSpawn + 60,
      }).code,
    ).toBe("PROCESS_UPTIME_OUT_OF_TOLERANCE")
    expect(
      classifyCollectorsFresh(series, Math.floor(Date.now() / 1000) + 3_600)
        .code,
    ).toMatch(/STAMP_INCONSISTENT|AGE_OUT/)
    const failing = new Map(series)
    failing.set('peephole_collector_last_run_ok{collector="shared_db"}', 0)
    expect(
      classifyCollectorsFresh(failing, Math.floor(Date.now() / 1000)).code,
    ).toBe("COLLECTOR_SHARED_DB_LAST_RUN_NOT_OK")
  })

  it("RSS tolerance is a stated band, not an equality", () => {
    const base = {
      rssBeforeBytes: 200 * 1048576,
      rssAfterBytes: 210 * 1048576,
      secondsSinceSpawn: 100,
    }
    const series = (rssMiB: number) =>
      new Map<string, number>([
        ["peephole_process_resident_memory_bytes", rssMiB * 1048576],
        ["peephole_process_heap_used_bytes", 50 * 1048576],
        ["peephole_process_uptime_seconds", 100],
        ['peephole_event_loop_delay_seconds{quantile="0.5"}', 0.01],
        ['peephole_event_loop_delay_seconds{quantile="0.99"}', 0.02],
        ['peephole_event_loop_delay_seconds{quantile="max"}', 0.03],
      ])
    expect(classifyProcessResources(series(205), base).verdict).toBe("PASS")
    expect(classifyProcessResources(series(160), base).verdict).toBe("PASS") // within -15% and -16 MiB
    expect(classifyProcessResources(series(300), base).verdict).toBe("FAIL")
    expect(classifyProcessResources(series(100), base).verdict).toBe("FAIL")
  })
})

describe("DB outage timeline", () => {
  const sample = (
    t: number,
    over: Partial<OutageSample> = {},
  ): OutageSample => ({
    t,
    scrapeStatus: 200,
    healthzStatus: 200,
    readyzStatus: 503,
    sharedErrors: 0,
    sharedTimeouts: 0,
    sharedOk: 10,
    sharedLastOk: 1,
    sharedAgeSeconds: 3,
    cacheEntriesPresent: true,
    processLastOk: 1,
    collectorSessions: null,
    ...over,
  })
  const good = (): OutageSample[] => [
    sample(1, { sharedAgeSeconds: 4 }),
    sample(20, { sharedErrors: 1, sharedLastOk: 0, sharedAgeSeconds: 23 }),
    sample(45, { sharedErrors: 3, sharedLastOk: 0, sharedAgeSeconds: 48 }),
    sample(75, {
      sharedErrors: 5,
      sharedLastOk: 0,
      sharedAgeSeconds: 78,
      cacheEntriesPresent: false,
    }),
    sample(95, {
      sharedErrors: 7,
      sharedLastOk: 0,
      sharedAgeSeconds: 98,
      cacheEntriesPresent: false,
    }),
  ]
  it("passes a timeline that keeps the value while fresh, omits it when stale and never counts a success", () => {
    const results = classifyOutageDuring(good())
    expect(results.every((r) => r.verdict === "PASS")).toBe(true)
    expect(results.map((r) => r.code)).toContain(
      "OUTAGE_VALUE_OMITTED_WHEN_STALE",
    )
  })
  it.each([
    [
      "a scrape that failed",
      (s: OutageSample[]) => (s[2] = { ...s[2]!, scrapeStatus: null }),
      "OUTAGE_SCRAPE_FAILED",
    ],
    [
      "a /healthz that was not 200",
      (s: OutageSample[]) => (s[1] = { ...s[1]!, healthzStatus: 503 }),
      "OUTAGE_HEALTHZ_NOT_200",
    ],
    [
      "a /readyz that never reported the outage",
      (s: OutageSample[]) =>
        s.forEach((_x, i) => (s[i] = { ...s[i]!, readyzStatus: 200 })),
      "OUTAGE_READYZ_NEVER_503",
    ],
    [
      "errors that were not recorded",
      (s: OutageSample[]) =>
        s.forEach(
          (_x, i) => (s[i] = { ...s[i]!, sharedErrors: 0, sharedLastOk: 1 }),
        ),
      "OUTAGE_FAILURES_NOT_RECORDED",
    ],
    [
      "a success counted while down",
      (s: OutageSample[]) => (s[4] = { ...s[4]!, sharedOk: 11 }),
      "OUTAGE_SUCCESS_COUNTED_WHILE_DOWN",
    ],
    [
      "an age that went down",
      (s: OutageSample[]) => (s[3] = { ...s[3]!, sharedAgeSeconds: 10 }),
      "OUTAGE_AGE_DECREASED_OR_MISSING",
    ],
    [
      "a value lost too early",
      (s: OutageSample[]) => (s[2] = { ...s[2]!, cacheEntriesPresent: false }),
      "OUTAGE_VALUE_LOST_TOO_EARLY",
    ],
    [
      "a stale value still served",
      (s: OutageSample[]) => (s[4] = { ...s[4]!, cacheEntriesPresent: true }),
      "OUTAGE_STALE_VALUE_STILL_SERVED",
    ],
    [
      "another collector affected",
      (s: OutageSample[]) => (s[2] = { ...s[2]!, processLastOk: 0 }),
      "OUTAGE_OTHER_COLLECTOR_AFFECTED",
    ],
  ])("fails %s", (_label, mutate, code) => {
    const samples = good()
    mutate(samples)
    expect(classifyOutageDuring(samples).map((r) => r.code)).toContain(code)
  })
  it("an outage that never got stale is inconclusive about omission, not a pass", () => {
    const short = good().slice(0, 3)
    expect(
      classifyOutageDuring(short).find((r) => r.code.includes("STALE"))
        ?.verdict,
    ).toBe("INCONCLUSIVE")
  })
  it("too few samples prove nothing", () => {
    expect(classifyOutageDuring(good().slice(0, 2))[0]?.verdict).toBe(
      "INCONCLUSIVE",
    )
  })
  it("recovery needs a new success, a restored value and a reset age", () => {
    const down = sample(95, {
      sharedOk: 10,
      sharedLastOk: 0,
      sharedAgeSeconds: 98,
      cacheEntriesPresent: false,
    })
    const up = sample(130, {
      sharedOk: 12,
      sharedLastOk: 1,
      sharedAgeSeconds: 4,
      cacheEntriesPresent: true,
    })
    expect(
      classifyOutageRecovery(down, up).every((r) => r.verdict === "PASS"),
    ).toBe(true)
    expect(
      classifyOutageRecovery(down, { ...up, sharedOk: 10 })[0]?.verdict,
    ).toBe("FAIL")
    expect(
      classifyOutageRecovery(down, { ...up, cacheEntriesPresent: false })[1]
        ?.verdict,
    ).toBe("FAIL")
    expect(
      classifyOutageRecovery(down, { ...up, sharedAgeSeconds: 90 })[2]?.verdict,
    ).toBe("FAIL")
  })
  it("collector sessions: at most one at a time, judged by the application name, not by the login role", () => {
    expect(
      classifyCollectorSessions([
        sample(1, { collectorSessions: 0 }),
        sample(2, { collectorSessions: 1 }),
      ]).verdict,
    ).toBe("PASS")
    expect(
      classifyCollectorSessions([sample(1, { collectorSessions: 2 })]).code,
    ).toBe("COLLECTOR_SESSIONS_ACCUMULATED")
    expect(
      classifyCollectorSessions([sample(1, { collectorSessions: null })])
        .verdict,
    ).toBe("INCONCLUSIVE")
  })
  it("builds a sample from a real exposition", async () => {
    const { text } = await liveExposition()
    const s = sampleFromExposition(text, {
      t: 5,
      healthzStatus: 200,
      readyzStatus: 200,
      collectorSessions: 0,
    })
    expect(s.scrapeStatus).toBe(200)
    expect(s.sharedOk).toBeGreaterThanOrEqual(1)
    expect(s.cacheEntriesPresent).toBe(true)
    expect(
      sampleFromExposition(null, {
        t: 5,
        healthzStatus: 200,
        readyzStatus: 200,
        collectorSessions: null,
      }).scrapeStatus,
    ).toBeNull()
  })
})

describe("is stopping pgtest safe?", () => {
  const row = (
    datname: string | null,
    usename: string | null,
    backend_type = "client backend",
  ) => ({
    datname,
    usename,
    application_name: "",
    backend_type,
    pid: 1,
  })
  const allowed = { database: "peephole_b2_test_m4", role: "p5_m4" }
  it("is safe only when every client session is the dedicated database's own role (or the operator's maintenance login)", () => {
    expect(
      classifyOutageSafety(
        [
          row("peephole_b2_test_m4", "p5_m4"),
          row("postgres", "postgres"),
          row(null, null, "autovacuum launcher"),
        ],
        allowed,
      ).verdict,
    ).toBe("PASS")
    expect(classifyOutageSafety([], allowed).verdict).toBe("PASS")
  })
  it.each([
    ["another database in use", [row("peephole_ci", "peephole_ci")]],
    [
      "another role on our database",
      [row("peephole_b2_test_m4", "someone_else")],
    ],
    ["our role on another database", [row("template1", "p5_m4")]],
    ["a session without a database", [row(null, "p5_m4")]],
  ])("is not safe with %s", (_label, rows) => {
    expect(classifyOutageSafety(rows, allowed)).toMatchObject({
      verdict: "FAIL",
      code: "OUTAGE_FOREIGN_SESSIONS",
    })
  })
})

describe("every observation the harness can emit is a valid evidence line", () => {
  it("formats the results of all M4 classifiers (a bad detail key once ended a real run)", async () => {
    const { series } = await liveExposition()
    const rss = series.get("peephole_process_resident_memory_bytes") ?? 0
    const ok = Object.fromEntries(READINESS.map((c) => [c, 1])) as never
    const all = [
      classifyCollectorsFresh(series, Math.floor(Date.now() / 1000)),
      classifyEmptyDatabaseZeros(series),
      classifyWorkerLoops(series),
      classifyProcessResources(series, {
        rssBeforeBytes: rss,
        rssAfterBytes: rss,
        secondsSinceSpawn: series.get("peephole_process_uptime_seconds") ?? 0,
      }),
      classifyReadinessMirror(series, ok),
      classifyCollectorSessions([{ collectorSessions: 1 } as OutageSample]),
      classifyOutageSafety([], { database: "d", role: "r" }),
      ...classifyOutageDuring([]),
    ]
    // failing variants carry details too
    const broken = new Map(series)
    broken.set('peephole_collector_last_run_ok{collector="shared_db"}', 0)
    all.push(
      classifyCollectorsFresh(broken, 0),
      classifyEmptyDatabaseZeros(new Map()),
      classifyWorkerLoops(new Map(series)),
    )
    for (const observation of all)
      expect(() =>
        formatObservation({
          mode: "on",
          check: "SOME_CHECK",
          sourceSha: "a".repeat(40),
          observation,
        }),
      ).not.toThrow()
  })
})
