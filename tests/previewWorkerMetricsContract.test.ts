// Contract test for the worker metrics aggregator (originated as the P3B-1 independent acceptance test).
import { describe, expect, it } from "vitest"
import {
  WORKER_METRICS_DURATION_BUCKETS_MS,
  WORKER_METRICS_SCHEMA,
  createWorkerMetrics,
} from "../services/preview-worker/workerMetrics"
import {
  WORKER_LOG_SCHEMA,
  createWorkerJobLogger,
  type WorkerLogEvent,
} from "../services/preview-worker/workerLog"

const BOUNDS = [
  5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000, 120000,
  300000,
]
const PHASES = ["fetch", "install", "build", "publish"]
const ERROR_CODES = [
  "FETCH_FAILED",
  "INSTALL_FAILED",
  "BUILD_FAILED",
  "PUBLISH_FAILED",
  "RUNNER_TIMEOUT",
  "RUNNER_DISK_LIMIT",
  "RUNNER_UNAVAILABLE",
  "ARTIFACT_UNAVAILABLE",
  "UNKNOWN",
]
const LEASE_OUTCOMES = [
  "acknowledged",
  "acknowledge_lost",
  "released",
  "release_lost",
  "release_failed",
]

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any

function ev(event: string, extra: Record<string, unknown> = {}): Any {
  return {
    schema: WORKER_LOG_SCHEMA,
    event,
    correlationId: "job-1",
    ...extra,
  }
}

function withThrowingGetter(target: Any, key: string): Any {
  Object.defineProperty(target, key, {
    enumerable: true,
    get(): never {
      throw new Error("boom")
    },
  })
  return target
}

function leafPaths(value: unknown, prefix = ""): string[] {
  if (Array.isArray(value)) return [`${prefix}[${value.length}]`]
  if (value !== null && typeof value === "object") {
    return Object.keys(value as object)
      .sort()
      .flatMap((k) =>
        leafPaths((value as Record<string, unknown>)[k], `${prefix}/${k}`),
      )
  }
  return [prefix]
}

function hist(snapshotHistogram: Any) {
  return snapshotHistogram
}

function expectedLeafPaths(): string[] {
  const paths: string[] = [
    "/schema",
    "/durationBucketsMs[15]",
    "/counters/jobs_started_total",
    "/counters/queue_wait_unknown_total",
    "/counters/jobs_total/ok",
    "/counters/jobs_total/failed",
    "/counters/lease_recovered_total",
    "/counters/cleanup_total/ok",
    "/counters/cleanup_total/failed",
    "/counters/lease_renew_total/ok",
    "/counters/lease_renew_total/lost",
    "/counters/lease_renew_total/error",
    "/counters/cache_recheck_total/reused",
    "/counters/cache_recheck_total/miss",
  ]
  for (const c of ERROR_CODES) paths.push(`/counters/job_errors_total/${c}`)
  for (const o of LEASE_OUTCOMES) paths.push(`/counters/lease_total/${o}`)
  const h = (p: string) => [
    `${p}/count`,
    `${p}/sumMs`,
    `${p}/bucketCounts[${BOUNDS.length + 1}]`,
  ]
  for (const ph of PHASES)
    paths.push(...h(`/histograms/phase_duration_ms/${ph}`))
  paths.push(...h("/histograms/job_duration_ms/ok"))
  paths.push(...h("/histograms/job_duration_ms/failed"))
  paths.push(...h("/histograms/sandbox_allocation_ms"))
  paths.push(...h("/histograms/queue_wait_ms"))
  paths.push(...h("/histograms/lease_duration_ms"))
  return paths.sort()
}

describe("worker metrics: constants and fresh snapshot", () => {
  it("exports the frozen schema and bucket bounds", () => {
    expect(WORKER_METRICS_SCHEMA).toBe("peephole.worker-metrics.v1")
    expect([...WORKER_METRICS_DURATION_BUCKETS_MS]).toEqual(BOUNDS)
  })

  it("a fresh snapshot has exactly the frozen series, all zero", () => {
    const s = createWorkerMetrics().snapshot() as Any
    expect(s.schema).toBe("peephole.worker-metrics.v1")
    expect(s.durationBucketsMs).toEqual(BOUNDS)
    expect(leafPaths(s).sort()).toEqual(expectedLeafPaths())
    const zeroCheck = (v: Any, path: string): void => {
      if (Array.isArray(v)) {
        if (path !== "durationBucketsMs") {
          expect(v.every((x: number) => x === 0)).toBe(true)
          expect(v).toHaveLength(BOUNDS.length + 1)
        }
      } else if (v && typeof v === "object") {
        for (const k of Object.keys(v)) zeroCheck(v[k], k)
      } else if (typeof v === "number") expect(v).toBe(0)
    }
    zeroCheck(s.counters, "counters")
    zeroCheck(s.histograms, "histograms")
  })

  it("snapshot is plain JSON data", () => {
    const m = createWorkerMetrics()
    m.record(ev("job_completed"))
    const s = m.snapshot()
    expect(JSON.parse(JSON.stringify(s))).toEqual(s)
    expect(Object.getPrototypeOf(s)).toBe(Object.prototype)
  })
})

describe("worker metrics: event mapping", () => {
  it("job_started with a known wait feeds queue_wait_ms and jobs_started_total", () => {
    const m = createWorkerMetrics()
    m.record(ev("job_started", { queueWaitMs: 120, queueWaitKnown: true }))
    const s = m.snapshot() as Any
    expect(s.counters.jobs_started_total).toBe(1)
    expect(s.counters.queue_wait_unknown_total).toBe(0)
    expect(hist(s.histograms.queue_wait_ms).count).toBe(1)
    expect(s.histograms.queue_wait_ms.sumMs).toBe(120)
    expect(s.histograms.queue_wait_ms.bucketCounts[5]).toBe(1) // 100 < 120 <= 250
  })

  it("job_started with an unknown or invalid wait counts as unknown, never as zero", () => {
    const m = createWorkerMetrics()
    m.record(ev("job_started", { queueWaitKnown: false }))
    m.record(ev("job_started"))
    m.record(ev("job_started", { queueWaitMs: 5, queueWaitKnown: false }))
    m.record(ev("job_started", { queueWaitMs: -1, queueWaitKnown: true }))
    m.record(
      ev("job_started", { queueWaitMs: Number.NaN, queueWaitKnown: true }),
    )
    m.record(ev("job_started", { queueWaitMs: "7", queueWaitKnown: true }))
    m.record(ev("job_started", { queueWaitKnown: true }))
    const s = m.snapshot() as Any
    expect(s.counters.jobs_started_total).toBe(7)
    expect(s.counters.queue_wait_unknown_total).toBe(7)
    expect(s.histograms.queue_wait_ms.count).toBe(0)
    expect(s.histograms.queue_wait_ms.sumMs).toBe(0)
  })

  it("cache_recheck counts reused and miss only", () => {
    const m = createWorkerMetrics()
    m.record(ev("cache_recheck", { result: "reused" }))
    m.record(ev("cache_recheck", { result: "reused" }))
    m.record(ev("cache_recheck", { result: "miss" }))
    m.record(ev("cache_recheck", { result: "other" }))
    m.record(ev("cache_recheck"))
    const c = (m.snapshot() as Any).counters.cache_recheck_total
    expect(c).toEqual({ reused: 2, miss: 1 })
  })

  it("sandbox_allocated feeds sandbox_allocation_ms", () => {
    const m = createWorkerMetrics()
    m.record(ev("sandbox_allocated", { durationMs: 40 }))
    m.record(ev("sandbox_allocated", { durationMs: 3000 }))
    const h = (m.snapshot() as Any).histograms.sandbox_allocation_ms
    expect(h.count).toBe(2)
    expect(h.sumMs).toBe(3040)
    expect(h.bucketCounts[3]).toBe(1) // 25 < 40 <= 50
    expect(h.bucketCounts[9]).toBe(1) // 2500 < 3000 <= 5000
  })

  it("phase_finished is bucketed per phase, regardless of outcome", () => {
    const m = createWorkerMetrics()
    m.record(
      ev("phase_finished", { phase: "fetch", outcome: "ok", durationMs: 8 }),
    )
    m.record(
      ev("phase_finished", {
        phase: "build",
        outcome: "failed",
        durationMs: 8,
      }),
    )
    m.record(
      ev("phase_finished", {
        phase: "build",
        outcome: "ok",
        durationMs: 70000,
      }),
    )
    const h = (m.snapshot() as Any).histograms.phase_duration_ms
    expect(h.fetch.count).toBe(1)
    expect(h.fetch.bucketCounts[1]).toBe(1)
    expect(h.build.count).toBe(2)
    expect(h.build.sumMs).toBe(70008)
    expect(h.build.bucketCounts[1]).toBe(1)
    expect(h.build.bucketCounts[13]).toBe(1) // 60000 < 70000 <= 120000
    expect(h.install.count).toBe(0)
    expect(h.publish.count).toBe(0)
  })

  it("job_completed and job_failed", () => {
    const m = createWorkerMetrics()
    m.record(ev("job_completed", { durationMs: 10 }))
    m.record(ev("job_completed", { durationMs: 10 }))
    m.record(ev("job_failed", { errorCode: "BUILD_FAILED", durationMs: 10 }))
    m.record(ev("job_failed", { errorCode: "RUNNER_TIMEOUT", durationMs: 10 }))
    m.record(ev("job_failed", { errorCode: "BUILD_FAILED", durationMs: 10 }))
    const c = (m.snapshot() as Any).counters
    expect(c.jobs_total).toEqual({ ok: 2, failed: 3 })
    expect(c.job_errors_total.BUILD_FAILED).toBe(2)
    expect(c.job_errors_total.RUNNER_TIMEOUT).toBe(1)
    expect(c.job_errors_total.UNKNOWN).toBe(0)
  })

  it("job_failed maps every non-enumerated error code to UNKNOWN", () => {
    const m = createWorkerMetrics()
    for (const code of [
      "SECRET_TOKEN_abc123",
      "__proto__",
      "constructor",
      42,
      undefined,
      null,
      {},
      "build_failed",
    ]) {
      m.record(ev("job_failed", { errorCode: code }))
    }
    m.record(ev("job_failed", { errorCode: "UNKNOWN" }))
    const s = m.snapshot() as Any
    expect(s.counters.jobs_total.failed).toBe(9)
    expect(s.counters.job_errors_total.UNKNOWN).toBe(9)
    expect(JSON.stringify(s)).not.toContain("SECRET_TOKEN")
    expect(leafPaths(s).sort()).toEqual(expectedLeafPaths())
  })

  it("every defined error code has its own series", () => {
    const m = createWorkerMetrics()
    for (const code of ERROR_CODES.slice(0, 8)) {
      m.record(ev("job_failed", { errorCode: code }))
    }
    const e = (m.snapshot() as Any).counters.job_errors_total
    for (const code of ERROR_CODES.slice(0, 8)) expect(e[code]).toBe(1)
    expect(e.UNKNOWN).toBe(0)
  })

  it("cleanup_finished counts ok and failed only", () => {
    const m = createWorkerMetrics()
    m.record(ev("cleanup_finished", { outcome: "ok", durationMs: 4 }))
    m.record(ev("cleanup_finished", { outcome: "failed", durationMs: 4 }))
    m.record(ev("cleanup_finished", { outcome: "failed", durationMs: 4 }))
    m.record(ev("cleanup_finished", { outcome: "weird" }))
    expect((m.snapshot() as Any).counters.cleanup_total).toEqual({
      ok: 1,
      failed: 2,
    })
  })

  it("lease_renewed counts ok, lost and error only", () => {
    const m = createWorkerMetrics()
    m.record(ev("lease_renewed", { renewOutcome: "ok", attempt: 1 }))
    m.record(ev("lease_renewed", { renewOutcome: "lost", attempt: 1 }))
    m.record(ev("lease_renewed", { renewOutcome: "error", attempt: 1 }))
    m.record(ev("lease_renewed", { renewOutcome: "ok", attempt: 1 }))
    m.record(ev("lease_renewed", { renewOutcome: "nope" }))
    expect((m.snapshot() as Any).counters.lease_renew_total).toEqual({
      ok: 2,
      lost: 1,
      error: 1,
    })
  })

  it("lease_finished counts each outcome and feeds lease_duration_ms", () => {
    const m = createWorkerMetrics()
    LEASE_OUTCOMES.forEach((o, i) =>
      m.record(
        ev("lease_finished", { leaseOutcome: o, durationMs: 10 * (i + 1) }),
      ),
    )
    m.record(
      ev("lease_finished", { leaseOutcome: "acknowledged", durationMs: 1 }),
    )
    const s = m.snapshot() as Any
    expect(s.counters.lease_total).toEqual({
      acknowledged: 2,
      acknowledge_lost: 1,
      released: 1,
      release_lost: 1,
      release_failed: 1,
    })
    expect(s.histograms.lease_duration_ms.count).toBe(6)
    expect(s.histograms.lease_duration_ms.sumMs).toBe(151)
  })

  it("lease_finished with a valid outcome but invalid duration still counts the outcome", () => {
    const m = createWorkerMetrics()
    m.record(
      ev("lease_finished", {
        leaseOutcome: "released",
        durationMs: Number.NaN,
      }),
    )
    m.record(ev("lease_finished", { leaseOutcome: "released" }))
    const s = m.snapshot() as Any
    expect(s.counters.lease_total.released).toBe(2)
    expect(s.histograms.lease_duration_ms.count).toBe(0)
  })

  it("lease_finished with an unknown outcome is ignored entirely", () => {
    const m = createWorkerMetrics()
    m.record(ev("lease_finished", { leaseOutcome: "mystery", durationMs: 50 }))
    const s = m.snapshot() as Any
    expect(s.histograms.lease_duration_ms.count).toBe(0)
    expect(Object.values(s.counters.lease_total).every((v) => v === 0)).toBe(
      true,
    )
  })

  it("lease_acquired changes only the recovery counter, and only for a literal recovered=true", () => {
    const m = createWorkerMetrics()
    const before = JSON.stringify(m.snapshot())
    for (const recovered of [false, undefined, "true", 1, null, {}])
      m.record(ev("lease_acquired", { attempt: 2, recovered, abandon: true }))
    expect(JSON.stringify(m.snapshot())).toBe(before)
    m.record(
      ev("lease_acquired", { attempt: 2, recovered: true, abandon: false }),
    )
    const s = m.snapshot() as Any
    expect(s.counters.lease_recovered_total).toBe(1)
    // nothing else moved
    const strip = (x: Any) => ({
      ...x,
      counters: { ...x.counters, lease_recovered_total: 0 },
    })
    expect(JSON.stringify(strip(s))).toBe(before)
  })

  it("job duration: observed for completed and failed jobs, unknown durations are counted as jobs but never as 0 ms", () => {
    const m = createWorkerMetrics()
    m.record(ev("job_completed", { durationMs: 40 }))
    m.record(ev("job_completed", { durationMs: Number.NaN }))
    m.record(ev("job_completed"))
    m.record(ev("job_completed", { durationMs: -1 }))
    m.record(ev("job_failed", { errorCode: "BUILD_FAILED", durationMs: 7000 }))
    m.record(ev("job_failed", { errorCode: "BUILD_FAILED" }))
    const s = m.snapshot() as Any
    expect(s.counters.jobs_total).toEqual({ ok: 4, failed: 2 })
    expect(s.histograms.job_duration_ms.ok.count).toBe(1)
    expect(s.histograms.job_duration_ms.ok.sumMs).toBe(40)
    expect(s.histograms.job_duration_ms.ok.bucketCounts[0]).toBe(0) // not in the 5 ms bucket
    expect(s.histograms.job_duration_ms.failed.count).toBe(1)
    expect(s.histograms.job_duration_ms.failed.sumMs).toBe(7000)
  })

  it("a job whose clock misbehaved is counted but its duration is unknown, never an observed 0 (durationKnown=false)", () => {
    const m = createWorkerMetrics()
    // a clock that goes backwards, one that throws, one that is not finite
    const clocks: Array<() => number> = [
      (() => {
        const t = [100, 50]
        return () => t.shift() ?? 50
      })(),
      (() => {
        let n = 0
        return () => {
          n += 1
          if (n > 1) throw new Error("clock")
          return 10
        }
      })(),
      (() => {
        let n = 0
        return () => (++n > 1 ? Number.NaN : 10)
      })(),
    ]
    for (const clock of clocks) {
      const logger = createWorkerJobLogger("job-z", {
        sink: m.sink,
        now: clock,
      })
      const started = logger.now()
      const event = logger.jobCompleted(started)
      expect(event.durationKnown).toBe(false)
      expect(event.durationMs).toBe(0) // the log contract is unchanged
    }
    const failed = createWorkerJobLogger("job-z", {
      sink: m.sink,
      now: () => {
        throw new Error("c")
      },
    })
    expect(failed.jobFailed("BUILD_FAILED", 0).durationKnown).toBe(false)
    const s = m.snapshot() as Any
    expect(s.counters.jobs_total).toEqual({ ok: 3, failed: 1 })
    expect(s.histograms.job_duration_ms.ok.count).toBe(0)
    expect(s.histograms.job_duration_ms.failed.count).toBe(0)
  })

  it("a healthy clock gives durationKnown=true and a real measurement, even for a true 0 ms job", () => {
    const m = createWorkerMetrics()
    const logger = createWorkerJobLogger("job-q", {
      sink: m.sink,
      now: () => 5,
    })
    expect(logger.jobCompleted(5).durationKnown).toBe(true)
    const s = m.snapshot() as Any
    expect(s.histograms.job_duration_ms.ok.count).toBe(1)
    expect(s.histograms.job_duration_ms.ok.bucketCounts[0]).toBe(1)
  })

  it("events from a sink that does not send durationKnown are still observed (older emitters)", () => {
    const m = createWorkerMetrics()
    m.record(ev("job_completed", { durationMs: 30 }))
    expect((m.snapshot() as Any).histograms.job_duration_ms.ok.count).toBe(1)
  })

  it("a cache-reuse completion is a job duration of its own kind only through cache_recheck, never a second job", () => {
    const m = createWorkerMetrics()
    m.record(ev("cache_recheck", { result: "reused" }))
    m.record(ev("job_completed", { durationMs: 12 }))
    const s = m.snapshot() as Any
    expect(s.counters.cache_recheck_total.reused).toBe(1)
    expect(s.counters.jobs_total.ok).toBe(1)
    expect(s.histograms.job_duration_ms.ok.count).toBe(1)
    expect(s.histograms.phase_duration_ms.build.count).toBe(0) // no build ran
  })
})

describe("worker metrics: histogram buckets", () => {
  it("places every boundary value in its own bucket (upper bound inclusive)", () => {
    BOUNDS.forEach((b, i) => {
      const m = createWorkerMetrics()
      m.record(ev("sandbox_allocated", { durationMs: b }))
      const h = (m.snapshot() as Any).histograms.sandbox_allocation_ms
      expect(h.bucketCounts[i]).toBe(1)
      expect(h.bucketCounts.reduce((a: number, x: number) => a + x, 0)).toBe(1)
    })
  })

  it("places the value just above each boundary in the next bucket, the last into overflow", () => {
    BOUNDS.forEach((b, i) => {
      const m = createWorkerMetrics()
      m.record(ev("sandbox_allocated", { durationMs: b + 1 }))
      const h = (m.snapshot() as Any).histograms.sandbox_allocation_ms
      expect(h.bucketCounts[i + 1]).toBe(1)
    })
    const m = createWorkerMetrics()
    m.record(ev("sandbox_allocated", { durationMs: Number.MAX_SAFE_INTEGER }))
    const h = (m.snapshot() as Any).histograms.sandbox_allocation_ms
    expect(h.bucketCounts[BOUNDS.length]).toBe(1)
  })

  it("accepts zero and fractional durations", () => {
    const m = createWorkerMetrics()
    m.record(ev("sandbox_allocated", { durationMs: 0 }))
    m.record(ev("sandbox_allocated", { durationMs: 0.5 }))
    m.record(ev("sandbox_allocated", { durationMs: 5.5 }))
    const h = (m.snapshot() as Any).histograms.sandbox_allocation_ms
    expect(h.bucketCounts[0]).toBe(2)
    expect(h.bucketCounts[1]).toBe(1)
    expect(h.count).toBe(3)
    expect(h.sumMs).toBeCloseTo(6, 9)
  })

  it("bucket counts always sum to count", () => {
    const m = createWorkerMetrics()
    for (let i = 0; i < 500; i++) {
      m.record(
        ev("phase_finished", {
          phase: "install",
          outcome: "ok",
          durationMs: i * 997,
        }),
      )
    }
    const h = (m.snapshot() as Any).histograms.phase_duration_ms.install
    expect(h.count).toBe(500)
    expect(h.bucketCounts.reduce((a: number, x: number) => a + x, 0)).toBe(500)
  })

  it("ignores invalid durations without touching any series of that histogram", () => {
    const m = createWorkerMetrics()
    for (const d of [
      Number.NaN,
      Infinity,
      -Infinity,
      -1,
      "5",
      null,
      undefined,
      {},
      [],
      true,
    ]) {
      m.record(ev("sandbox_allocated", { durationMs: d }))
      m.record(
        ev("phase_finished", { phase: "fetch", outcome: "ok", durationMs: d }),
      )
    }
    const s = m.snapshot() as Any
    expect(s.histograms.sandbox_allocation_ms.count).toBe(0)
    expect(s.histograms.sandbox_allocation_ms.sumMs).toBe(0)
    expect(s.histograms.phase_duration_ms.fetch.count).toBe(0)
    expect(Number.isNaN(s.histograms.phase_duration_ms.fetch.sumMs)).toBe(false)
  })
})

describe("worker metrics: bounded labels and no sensitive data", () => {
  it("unknown phases and labels never create series", () => {
    const m = createWorkerMetrics()
    for (const phase of [
      "__proto__",
      "constructor",
      "toString",
      "evil",
      "",
      7,
      null,
    ]) {
      m.record(ev("phase_finished", { phase, outcome: "ok", durationMs: 10 }))
    }
    const s = m.snapshot() as Any
    expect(leafPaths(s).sort()).toEqual(expectedLeafPaths())
    for (const p of PHASES)
      expect(s.histograms.phase_duration_ms[p].count).toBe(0)
    expect(({} as Any).evil).toBeUndefined()
    expect(({} as Any).count).toBeUndefined()
  })

  it("thousands of events with unique ids and hostile extra fields keep the exact series set", () => {
    const m = createWorkerMetrics()
    const secrets: string[] = []
    for (let i = 0; i < 3000; i++) {
      const id = `job-${i}-${(i * 7919).toString(16)}`
      const secret = `ghp_SECRET${i}`
      secrets.push(secret, id)
      const hostile = {
        correlationId: id,
        jobId: id,
        repository: `owner/repo-${i}`,
        workerId: `worker-${i}`,
        message: secret,
        token: secret,
        env: { KEY: secret },
        stack: `Error at ${secret}`,
      }
      m.record(
        ev("job_started", { ...hostile, queueWaitMs: i, queueWaitKnown: true }),
      )
      m.record(
        ev("phase_finished", {
          ...hostile,
          phase: PHASES[i % 4],
          outcome: "ok",
          durationMs: i,
        }),
      )
      m.record(
        ev("job_failed", { ...hostile, errorCode: secret, durationMs: i }),
      )
      m.record(
        ev("lease_finished", {
          ...hostile,
          leaseOutcome: LEASE_OUTCOMES[i % 5],
          durationMs: i,
        }),
      )
    }
    const s = m.snapshot()
    expect(leafPaths(s).sort()).toEqual(expectedLeafPaths())
    const text = JSON.stringify(s)
    for (const secret of secrets.slice(0, 200))
      expect(text).not.toContain(secret)
    expect(text).not.toContain("owner/repo")
    expect(text).not.toMatch(/worker-d/)
    expect(text).not.toMatch(/job-d/)
    expect((s as Any).counters.jobs_started_total).toBe(3000)
  })

  it("100k identical events do not grow the snapshot", () => {
    const m = createWorkerMetrics()
    const before = leafPaths(m.snapshot()).length
    const event = ev("lease_finished", {
      leaseOutcome: "acknowledged",
      durationMs: 12,
    })
    for (let i = 0; i < 100000; i++) m.record(event)
    const s = m.snapshot() as Any
    expect(leafPaths(s).length).toBe(before)
    expect(s.counters.lease_total.acknowledged).toBe(100000)
    expect(s.histograms.lease_duration_ms.count).toBe(100000)
    expect(s.histograms.lease_duration_ms.sumMs).toBe(1200000)
  })
})

describe("worker metrics: robustness (never throws, never changes shape)", () => {
  it("ignores non-event inputs", () => {
    const m = createWorkerMetrics()
    const before = JSON.stringify(m.snapshot())
    const inputs: unknown[] = [
      null,
      undefined,
      0,
      42,
      "job_completed",
      true,
      [],
      [ev("job_completed")],
      () => undefined,
      Symbol("x"),
      {},
      { event: "job_completed" },
      { schema: WORKER_LOG_SCHEMA },
      { schema: "peephole.worker-log.v2", event: "job_completed" },
      ev("unknown_event"),
      ev("__proto__"),
      ev(7 as unknown as string),
    ]
    for (const input of inputs) expect(() => m.record(input)).not.toThrow()
    expect(JSON.stringify(m.snapshot())).toBe(before)
  })

  it("survives throwing getters, hostile proxies and frozen objects", () => {
    const m = createWorkerMetrics()
    const throwing = {
      schema: WORKER_LOG_SCHEMA,
      get event(): string {
        throw new Error("boom")
      },
    }
    const proxy = new Proxy(
      {},
      {
        get() {
          throw new Error("trap")
        },
        has() {
          throw new Error("trap")
        },
        ownKeys() {
          throw new Error("trap")
        },
      },
    )
    const frozen = Object.freeze(ev("job_completed"))
    const throwingValue = withThrowingGetter(
      ev("sandbox_allocated"),
      "durationMs",
    )
    expect(() => m.record(throwing)).not.toThrow()
    expect(() => m.record(proxy)).not.toThrow()
    expect(() => m.record(throwingValue)).not.toThrow()
    expect(() => m.record(frozen)).not.toThrow()
    const s = m.snapshot() as Any
    expect(s.counters.jobs_total.ok).toBe(1)
    expect(s.histograms.sandbox_allocation_ms.count).toBe(0)
    expect(leafPaths(s).sort()).toEqual(expectedLeafPaths())
  })

  it("a throwing event that would feed two series feeds neither, and later events still count", () => {
    const m = createWorkerMetrics()
    const evil = withThrowingGetter(
      ev("job_started", { queueWaitKnown: true }),
      "queueWaitMs",
    )
    expect(() => m.record(evil)).not.toThrow()
    const s = m.snapshot() as Any
    const started = s.counters.jobs_started_total
    const unknown = s.counters.queue_wait_unknown_total
    // either the whole event is dropped, or it counts as started + unknown; never half-applied
    expect(
      (started === 0 && unknown === 0) || (started === 1 && unknown === 1),
    ).toBe(true)
    expect(s.histograms.queue_wait_ms.count).toBe(0)
    m.record(ev("job_completed"))
    expect((m.snapshot() as Any).counters.jobs_total.ok).toBe(1)
  })

  it("record returns undefined and is synchronous", () => {
    const m = createWorkerMetrics()
    const out: unknown = m.record(ev("job_completed"))
    expect(out).toBeUndefined()
    expect((m.snapshot() as Any).counters.jobs_total.ok).toBe(1)
  })

  it("does not keep a reference to the event", () => {
    const m = createWorkerMetrics()
    const event = ev("cleanup_finished", { outcome: "ok", durationMs: 3 })
    m.record(event)
    event.outcome = "failed"
    event.durationMs = 99999
    expect((m.snapshot() as Any).counters.cleanup_total).toEqual({
      ok: 1,
      failed: 0,
    })
  })
})

describe("worker metrics: snapshot purity and isolation", () => {
  it("two consecutive snapshots are equal and distinct objects", () => {
    const m = createWorkerMetrics()
    m.record(ev("sandbox_allocated", { durationMs: 40 }))
    const a = m.snapshot()
    const b = m.snapshot()
    expect(a).toEqual(b)
    expect(a).not.toBe(b)
    expect((a as Any).counters).not.toBe((b as Any).counters)
    expect((a as Any).histograms.sandbox_allocation_ms.bucketCounts).not.toBe(
      (b as Any).histograms.sandbox_allocation_ms.bucketCounts,
    )
  })

  it("mutating a snapshot never changes the metrics", () => {
    const m = createWorkerMetrics()
    m.record(ev("job_completed"))
    const a = m.snapshot() as Any
    a.counters.jobs_total.ok = 999
    a.counters.extra = 1
    a.durationBucketsMs.push(1)
    a.durationBucketsMs[0] = 123
    a.histograms.sandbox_allocation_ms.bucketCounts[0] = 77
    a.histograms.sandbox_allocation_ms.count = 77
    delete a.histograms.queue_wait_ms
    const b = m.snapshot() as Any
    expect(b.counters.jobs_total.ok).toBe(1)
    expect(b.counters.extra).toBeUndefined()
    expect(b.durationBucketsMs).toEqual(BOUNDS)
    expect(b.histograms.sandbox_allocation_ms.bucketCounts[0]).toBe(0)
    expect(b.histograms.queue_wait_ms).toBeDefined()
    expect(leafPaths(b).sort()).toEqual(expectedLeafPaths())
  })

  it("a snapshot taken earlier is not changed by later events", () => {
    const m = createWorkerMetrics()
    m.record(ev("job_completed"))
    const early = m.snapshot() as Any
    m.record(ev("job_completed"))
    expect(early.counters.jobs_total.ok).toBe(1)
    expect((m.snapshot() as Any).counters.jobs_total.ok).toBe(2)
  })

  it("exported bucket bounds cannot be used to corrupt later instances", () => {
    try {
      ;(WORKER_METRICS_DURATION_BUCKETS_MS as number[]).push(1)
      ;(WORKER_METRICS_DURATION_BUCKETS_MS as number[])[0] = 1
    } catch {
      // frozen arrays throw in strict mode: fine
    }
    const s = createWorkerMetrics().snapshot() as Any
    expect(s.durationBucketsMs).toEqual(BOUNDS)
    expect(s.histograms.queue_wait_ms.bucketCounts).toHaveLength(
      BOUNDS.length + 1,
    )
  })

  it("instances are independent (no module-level state)", () => {
    const a = createWorkerMetrics()
    const b = createWorkerMetrics()
    a.record(ev("job_completed"))
    expect((b.snapshot() as Any).counters.jobs_total.ok).toBe(0)
    expect((a.snapshot() as Any).counters.jobs_total.ok).toBe(1)
  })
})

describe("worker metrics: use as a log sink", () => {
  it("sink is a function equal in effect to record and returns undefined", () => {
    const m = createWorkerMetrics()
    expect(typeof m.sink).toBe("function")
    const out: unknown = m.sink(ev("job_completed"))
    expect(out).toBeUndefined()
    const detached = m.sink
    detached(ev("job_completed"))
    expect((m.snapshot() as Any).counters.jobs_total.ok).toBe(2)
  })

  it("aggregates a full job produced by the real worker job logger", () => {
    const m = createWorkerMetrics()
    let t = 1000
    const logger = createWorkerJobLogger("job-abc", {
      sink: m.sink,
      now: () => t,
    })
    logger.jobStarted(75)
    logger.cacheRecheck("miss")
    let started = logger.now()
    t += 30
    logger.sandboxAllocated(started)
    started = logger.now()
    t += 4000
    logger.phaseFinished("install", "ok", started)
    started = logger.now()
    t += 20000
    logger.phaseFinished("build", "failed", started)
    const jobStarted = 1000
    logger.jobFailed("BUILD_FAILED", jobStarted)
    started = logger.now()
    t += 2
    logger.cleanupFinished("ok", started)
    logger.leaseAcquired(1, false, false)
    logger.leaseRenewed("ok", 1)
    logger.leaseRenewed("lost", 1)
    logger.leaseFinished("acknowledged", jobStarted, 1)

    const s = m.snapshot() as Any
    expect(s.counters.jobs_started_total).toBe(1)
    expect(s.counters.jobs_total).toEqual({ ok: 0, failed: 1 })
    expect(s.counters.job_errors_total.BUILD_FAILED).toBe(1)
    expect(s.counters.cache_recheck_total).toEqual({ reused: 0, miss: 1 })
    expect(s.counters.cleanup_total).toEqual({ ok: 1, failed: 0 })
    expect(s.counters.lease_renew_total).toEqual({ ok: 1, lost: 1, error: 0 })
    expect(s.counters.lease_total.acknowledged).toBe(1)
    expect(s.histograms.queue_wait_ms.sumMs).toBe(75)
    expect(s.histograms.sandbox_allocation_ms.sumMs).toBe(30)
    expect(s.histograms.phase_duration_ms.install.sumMs).toBe(4000)
    expect(s.histograms.phase_duration_ms.build.sumMs).toBe(20000)
    expect(s.histograms.lease_duration_ms.sumMs).toBe(24032)
    expect(JSON.stringify(s)).not.toContain("job-abc")
  })

  it("a logger with an unknown queue wait is counted as unknown", () => {
    const m = createWorkerMetrics()
    createWorkerJobLogger("job-x", { sink: m.sink }).jobStarted()
    const s = m.snapshot() as Any
    expect(s.counters.queue_wait_unknown_total).toBe(1)
    expect(s.histograms.queue_wait_ms.count).toBe(0)
  })

  it("never lets metrics affect the logger's caller", () => {
    const m = createWorkerMetrics()
    const logger = createWorkerJobLogger("job-y", { sink: m.sink })
    const e = logger.jobCompleted(0) as WorkerLogEvent
    expect(e.event).toBe("job_completed")
    expect(Object.keys(e).sort()).toEqual(
      [
        "correlationId",
        "durationKnown",
        "durationMs",
        "event",
        "schema",
      ].sort(),
    )
  })
})

describe("worker metrics: numeric edge cases", () => {
  it("keeps the sum finite and JSON-safe when it would overflow", () => {
    const m = createWorkerMetrics()
    m.record(ev("sandbox_allocated", { durationMs: Number.MAX_VALUE }))
    m.record(ev("sandbox_allocated", { durationMs: Number.MAX_VALUE }))
    const h = (m.snapshot() as Any).histograms.sandbox_allocation_ms
    expect(h.count).toBe(2)
    expect(h.bucketCounts[BOUNDS.length]).toBe(2)
    expect(Number.isFinite(h.sumMs)).toBe(true)
    expect(JSON.parse(JSON.stringify(h)).sumMs).toBe(h.sumMs)
  })

  it("ignores a revoked proxy without throwing", () => {
    const m = createWorkerMetrics()
    const revoked = Proxy.revocable({}, {})
    revoked.revoke()
    expect(() => m.record(revoked.proxy)).not.toThrow()
    expect((m.snapshot() as Any).counters.jobs_started_total).toBe(0)
  })
})
