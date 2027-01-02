import { afterEach, describe, expect, it, vi } from "vitest"

import { composeMetricsRuntime } from "../services/observability/metricsRuntime"
import type { MetricsRuntime } from "../services/observability/metricsRuntime"
import type { ProcessSources } from "../services/observability/processCollector"
import {
  SHARED_STATE_STATEMENTS,
  type SharedStateReader,
} from "../services/observability/sharedStateCollector"
import { NodePreviewApiServer } from "../services/preview-api/nodeHttpServer"
import type { SqlExecutor } from "../services/preview-api/postgres/database"
import { ReadinessProbe } from "../services/production/readiness"
import { WorkerLoopActivityTracker } from "../services/shared/workerActivity"
import { createWorkerMetrics } from "../services/preview-worker/workerMetrics"
import { parseExposition } from "./support/prometheusTextParser"
import { freeLoopbackPort } from "./support/serverCrashHarness"

const runtimes: MetricsRuntime[] = []
afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.stop()))
})

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const zeroQueue = {
  queued: "0",
  delayed: "0",
  leased: "0",
  expired: "0",
  oldest_age: 0,
}

function reader(
  mode:
    "ok" | "fail" | "hang" | "hang-abortable" | { ok: () => boolean } = "ok",
) {
  const calls = {
    aborted: 0,
    transactions: 0,
    statements: 0,
    open: 0,
    closed: 0,
  }
  const answers = new Map<string, unknown[]>([
    [
      SHARED_STATE_STATEMENTS.staticQueue,
      [
        {
          queued: "3",
          delayed: "1",
          leased: "2",
          expired: "1",
          oldest_age: 4.5,
        },
      ],
    ],
    [SHARED_STATE_STATEMENTS.fullstackQueue, [zeroQueue]],
    [SHARED_STATE_STATEMENTS.activeJobs, [{ status: "queued", n: "3" }]],
    [
      SHARED_STATE_STATEMENTS.duplicates,
      [{ duplicate_jobs: "2", duplicate_keys: "1" }],
    ],
    [
      SHARED_STATE_STATEMENTS.executingDuplicates,
      [{ duplicate_jobs: "1", duplicate_keys: "1" }],
    ],
    [SHARED_STATE_STATEMENTS.blockedSameKey, [{ blocked: "3" }]],
    [SHARED_STATE_STATEMENTS.perRequester, [{ max_active: "2" }]],
    [SHARED_STATE_STATEMENTS.artifactCache, [{ live: "7", expired: "0" }]],
  ])
  const r: SharedStateReader = {
    async transaction<T>(
      operation: (client: SqlExecutor) => Promise<T>,
      options?: { signal?: AbortSignal },
    ) {
      calls.transactions += 1
      calls.open += 1
      try {
        const failing =
          mode === "fail" || (typeof mode === "object" && !mode.ok())
        if (failing) throw new Error("connect ECONNREFUSED secret-host:5432")
        if (mode === "hang") return await new Promise<T>(() => undefined)
        if (mode === "hang-abortable")
          // a driver that honours the abort: the connection is destroyed and the read ends
          return await new Promise<T>((_resolve, reject) => {
            options?.signal?.addEventListener("abort", () => {
              calls.aborted += 1
              reject(new Error("TRANSACTION_ABORTED"))
            })
          })
        return await operation({
          query: async (text: string) => {
            calls.statements += 1
            const rows = answers.get(text) ?? []
            return { rows: rows as never[], rowCount: rows.length }
          },
        })
      } finally {
        calls.closed += 1
      }
    },
  }
  return { r, calls }
}

function build(
  env: NodeJS.ProcessEnv,
  collectors: NonNullable<
    Parameters<typeof composeMetricsRuntime>[0]["collectors"]
  >,
) {
  const lines: string[] = []
  const runtime = composeMetricsRuntime({
    env,
    otherPorts: [],
    workerMetrics: createWorkerMetrics(),
    version: () => "0.3.1",
    log: (line) => lines.push(line),
    collectors,
  })
  runtimes.push(runtime)
  return { runtime, lines }
}

const on = (port: number) =>
  ({
    PEEPHOLE_METRICS: "1",
    PEEPHOLE_METRICS_PORT: String(port),
  }) as NodeJS.ProcessEnv

const scrape = async (port: number): Promise<string> => {
  const response = await fetch(`http://127.0.0.1:${String(port)}/metrics`)
  expect(response.status).toBe(200)
  return response.text()
}
const valueOf = (text: string, series: string): number | undefined => {
  const line = text.split("\n").find((l) => l.startsWith(`${series} `))
  return line === undefined ? undefined : Number(line.slice(series.length + 1))
}
async function eventually<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  ms = 4_000,
): Promise<T> {
  const deadline = Date.now() + ms
  let last = await read()
  while (!done(last) && Date.now() < deadline) {
    await sleep(25)
    last = await read()
  }
  return last
}

const fast = { intervalMs: 100, timeoutMs: 50 }

function fakeProcess(): {
  sources: ProcessSources
  calls: { enable: number; disable: number }
} {
  const calls = { enable: 0, disable: 0 }
  return {
    calls,
    sources: {
      rssBytes: () => 5_000_000,
      heapUsedBytes: () => 2_000_000,
      uptimeSeconds: () => 12,
      loops: {},
      eventLoop: {
        read: () => ({ p50: 0.001, p99: 0.002, max: 0.003 }),
        reset() {},
        enable: () => void (calls.enable += 1),
        disable: () => void (calls.disable += 1),
      },
    },
  }
}

describe("collectors inside the metrics runtime", () => {
  it("publish shared state, process, worker loops and the readiness mirror, with freshness, in one strict exposition", async () => {
    const port = await freeLoopbackPort()
    const { r } = reader()
    const trackers = [
      new WorkerLoopActivityTracker(),
      new WorkerLoopActivityTracker(),
    ]
    trackers[0]?.polling(1_000)
    trackers[1]?.leaseStarted(30_000)
    const probe = new ReadinessProbe({
      checks: [
        { name: "database", run: () => true },
        { name: "disk", run: () => false },
      ],
      log: () => undefined,
    })
    await probe.isReady()
    const { runtime } = build(on(port), {
      database: r,
      readiness: probe,
      workerLoops: { static: trackers },
      ...fast,
    })
    await runtime.start()
    const text = await eventually(
      () => scrape(port),
      (t) =>
        valueOf(t, 'peephole_collector_last_run_ok{collector="shared_db"}') ===
          1 &&
        valueOf(t, 'peephole_collector_last_run_ok{collector="readiness"}') ===
          1 &&
        valueOf(t, 'peephole_collector_last_run_ok{collector="process"}') === 1,
    )
    expect(parseExposition(text)).toHaveLength(58)
    expect(
      valueOf(
        text,
        'peephole_shared_queue_depth{family="static",state="queued"}',
      ),
    ).toBe(3)
    expect(
      valueOf(
        text,
        'peephole_shared_queue_depth{family="static",state="delayed"}',
      ),
    ).toBe(1)
    expect(
      valueOf(text, 'peephole_shared_queue_expired_leases{family="static"}'),
    ).toBe(1)
    expect(
      valueOf(
        text,
        'peephole_shared_queue_oldest_available_age_seconds{family="static"}',
      ),
    ).toBe(4.5)
    expect(
      valueOf(text, 'peephole_shared_preview_jobs_active{status="queued"}'),
    ).toBe(3)
    expect(valueOf(text, "peephole_shared_inflight_duplicate_jobs")).toBe(2)
    expect(valueOf(text, "peephole_shared_artifact_cache_entries")).toBe(7)
    // the backend queue is in memory: its series is omitted, never zero
    expect(text).not.toContain('peephole_shared_queue_depth{family="backend"')
    expect(
      valueOf(text, 'peephole_worker_loops{family="static",state="idle"}'),
    ).toBe(1)
    expect(
      valueOf(text, 'peephole_worker_loops{family="static",state="busy"}'),
    ).toBe(1)
    expect(text).not.toContain('peephole_worker_loops{family="backend"')
    expect(valueOf(text, 'peephole_readiness_check_ok{check="database"}')).toBe(
      1,
    )
    expect(valueOf(text, 'peephole_readiness_check_ok{check="disk"}')).toBe(0)
    expect(text).not.toContain(
      'peephole_readiness_check_ok{check="maintenance"}',
    )
    expect(
      valueOf(text, "peephole_process_resident_memory_bytes"),
    ).toBeGreaterThan(1_000_000)
    expect(valueOf(text, "peephole_process_uptime_seconds")).toBeGreaterThan(0)
    expect(
      valueOf(
        text,
        'peephole_collector_runs_total{collector="shared_db",result="ok"}',
      ),
    ).toBeGreaterThanOrEqual(1)
    expect(
      valueOf(text, 'peephole_collector_age_seconds{collector="shared_db"}'),
    ).toBeGreaterThanOrEqual(0)
    expect(
      valueOf(
        text,
        'peephole_collector_last_success_timestamp_seconds{collector="shared_db"}',
      ),
    ).toBeGreaterThan(1_700_000_000)
    const lines = text
      .split("\n")
      .filter((l) => l !== "" && !l.startsWith("#")).length
    expect(lines).toBeLessThanOrEqual(585)
    // "secret" is also a legitimate maintenance task label; the hostile text in this test is the host name
    expect(text).not.toMatch(/secret-host|ECONNREFUSED/)
  })

  it("the scrape never reads the database: only the timer does", async () => {
    const port = await freeLoopbackPort()
    const { r, calls } = reader()
    const { runtime } = build(on(port), {
      database: r,
      ...fast,
      runner: { initialDelayMs: 3_600_000 }, // the first run is an hour away
      processSources: fakeProcess().sources,
    })
    await runtime.start()
    for (let i = 0; i < 40; i += 1) await scrape(port)
    expect(calls.transactions).toBe(0)
    expect(calls.statements).toBe(0)
  })

  it("one connection at a time, always released, and one transaction per interval", async () => {
    const port = await freeLoopbackPort()
    const { r, calls } = reader()
    const { runtime } = build(on(port), {
      database: r,
      ...fast,
      processSources: fakeProcess().sources,
    })
    await runtime.start()
    await sleep(450)
    await runtime.stop()
    expect(calls.transactions).toBeGreaterThanOrEqual(3)
    expect(calls.transactions).toBeLessThanOrEqual(6)
    expect(calls.open).toBe(calls.closed)
    expect(calls.statements).toBe(
      calls.transactions * (SHARED_STATE_STATEMENTS.setup.length + 7),
    )
  })

  it("a database that is down costs the values and a counter, never a scrape or a number", async () => {
    const port = await freeLoopbackPort()
    const { r } = reader("fail")
    const { runtime } = build(on(port), {
      database: r,
      ...fast,
      processSources: fakeProcess().sources,
    })
    await runtime.start()
    const text = await eventually(
      () => scrape(port),
      (t) =>
        (valueOf(
          t,
          'peephole_collector_runs_total{collector="shared_db",result="error"}',
        ) ?? 0) >= 2,
    )
    expect(
      valueOf(text, 'peephole_collector_last_run_ok{collector="shared_db"}'),
    ).toBe(0)
    expect(text).not.toContain("peephole_shared_queue_depth{")
    expect(
      valueOf(text, 'peephole_collector_age_seconds{collector="shared_db"}'),
    ).toBeUndefined()
    // other collectors are unaffected
    expect(
      valueOf(text, 'peephole_collector_last_run_ok{collector="process"}'),
    ).toBe(1)
    expect(text).not.toMatch(/ECONNREFUSED|secret-host/)
  })

  it("recovers, keeps the last value while fresh, and omits it once it is stale", async () => {
    const port = await freeLoopbackPort()
    let healthy = true
    const { r } = reader({ ok: () => healthy })
    const { runtime } = build(on(port), {
      database: r,
      ...fast,
      runner: { staleFactor: 3 }, // omitted after 300 ms without a success
      processSources: fakeProcess().sources,
    })
    await runtime.start()
    const first = await eventually(
      () => scrape(port),
      (t) => valueOf(t, "peephole_shared_artifact_cache_entries") === 7,
    )
    expect(valueOf(first, "peephole_shared_artifact_cache_entries")).toBe(7)
    healthy = false
    await sleep(150)
    const fresh = await scrape(port)
    expect(valueOf(fresh, "peephole_shared_artifact_cache_entries")).toBe(7) // still served
    const stale = await eventually(
      () => scrape(port),
      (t) => valueOf(t, "peephole_shared_artifact_cache_entries") === undefined,
    )
    expect(
      valueOf(stale, "peephole_shared_artifact_cache_entries"),
    ).toBeUndefined()
    expect(
      valueOf(stale, 'peephole_collector_last_run_ok{collector="shared_db"}'),
    ).toBe(0)
    expect(
      valueOf(stale, 'peephole_collector_age_seconds{collector="shared_db"}'),
    ).toBeGreaterThan(0.3)
    healthy = true
    const back = await eventually(
      () => scrape(port),
      (t) => valueOf(t, "peephole_shared_artifact_cache_entries") === 7,
    )
    expect(
      valueOf(back, 'peephole_collector_last_run_ok{collector="shared_db"}'),
    ).toBe(1)
  })

  it("a database call that never completes is one timeout; no second call is made; shutdown is bounded", async () => {
    const port = await freeLoopbackPort()
    const { r, calls } = reader("hang")
    const { runtime } = build(on(port), {
      database: r,
      ...fast,
      runner: { stopWaitMs: 200 },
      processSources: fakeProcess().sources,
    })
    await runtime.start()
    await sleep(700) // seven intervals
    const text = await scrape(port)
    expect(
      valueOf(
        text,
        'peephole_collector_runs_total{collector="shared_db",result="timeout"}',
      ),
    ).toBe(1)
    expect(
      valueOf(text, 'peephole_collector_last_run_ok{collector="shared_db"}'),
    ).toBe(0)
    expect(calls.transactions).toBe(1) // never a duplicate while the first is unfinished
    const begun = Date.now()
    await runtime.stop()
    expect(Date.now() - begun).toBeLessThan(1_500)
    await sleep(250)
    expect(calls.transactions).toBe(1)
  })

  it("a timeout aborts the database read, which ends it, so connections never accumulate and the next run can follow", async () => {
    const port = await freeLoopbackPort()
    const { r, calls } = reader("hang-abortable")
    const { runtime } = build(on(port), {
      database: r,
      ...fast,
      processSources: fakeProcess().sources,
    })
    await runtime.start()
    await sleep(700)
    const text = await scrape(port)
    expect(
      valueOf(
        text,
        'peephole_collector_runs_total{collector="shared_db",result="timeout"}',
      ),
    ).toBeGreaterThanOrEqual(2)
    // every read that was started has been aborted and closed except possibly the one running now
    expect(calls.transactions - calls.closed).toBeLessThanOrEqual(1)
    expect(calls.aborted).toBeGreaterThanOrEqual(2)
    await runtime.stop()
    expect(calls.open).toBe(calls.closed) // nothing left open after stop
  })

  it("stop aborts a read in progress at once instead of waiting for the bound", async () => {
    const port = await freeLoopbackPort()
    const { r, calls } = reader("hang-abortable")
    const { runtime } = build(on(port), {
      database: r,
      intervalMs: 10_000,
      timeoutMs: 8_000, // far longer than the test: only stop can end the read
      runner: { stopWaitMs: 5_000 },
      processSources: fakeProcess().sources,
    })
    await runtime.start()
    await sleep(150)
    expect(calls.transactions).toBe(1)
    const begun = Date.now()
    await runtime.stop()
    expect(Date.now() - begun).toBeLessThan(1_000)
    expect(calls.aborted).toBe(1)
    expect(calls.open).toBe(calls.closed)
  })

  it("stop clears the collectors, the event-loop sampling and the port, and nothing runs afterwards", async () => {
    const port = await freeLoopbackPort()
    const { r, calls } = reader()
    const proc = fakeProcess()
    const { runtime } = build(on(port), {
      database: r,
      ...fast,
      processSources: proc.sources,
    })
    await runtime.start()
    await sleep(250)
    expect(proc.calls.enable).toBe(1)
    await runtime.stop()
    expect(proc.calls.disable).toBe(1)
    const after = calls.transactions
    await sleep(350)
    expect(calls.transactions).toBe(after)
    await expect(
      fetch(`http://127.0.0.1:${String(port)}/metrics`),
    ).rejects.toThrow()
    await runtime.stop() // idempotent
    expect(proc.calls.disable).toBe(1)
  })

  it("a stop that arrives while the listener is still starting starts no collector", async () => {
    const port = await freeLoopbackPort()
    const { r, calls } = reader()
    const proc = fakeProcess()
    const { runtime } = build(on(port), {
      database: r,
      ...fast,
      processSources: proc.sources,
    })
    const starting = runtime.start()
    await runtime.stop()
    await starting
    await sleep(300)
    expect(calls.transactions).toBe(0)
    expect(proc.calls.enable).toBe(0)
  })
})

describe("metrics off or not listening: no collector exists", () => {
  it.each([
    ["unset", {}],
    ["off", { PEEPHOLE_METRICS: "0", PEEPHOLE_METRICS_PORT: "9100" }],
    ["bad flag", { PEEPHOLE_METRICS: "true", PEEPHOLE_METRICS_PORT: "9100" }],
    ["no port", { PEEPHOLE_METRICS: "1" }],
  ])(
    "%s: no timer, no database call, no event-loop sampling",
    async (_label, env) => {
      vi.useFakeTimers()
      const { r, calls } = reader()
      const proc = fakeProcess()
      const { runtime } = build(env as NodeJS.ProcessEnv, {
        database: r,
        ...fast,
        processSources: proc.sources,
      })
      await runtime.start()
      await vi.advanceTimersByTimeAsync(120_000)
      expect(vi.getTimerCount()).toBe(0)
      expect(calls.transactions).toBe(0)
      expect(proc.calls.enable).toBe(0)
      await runtime.stop()
    },
  )
  it("a port that is taken: the listener is not up, so no collector starts", async () => {
    const net = await import("node:net")
    const blocker = net.createServer()
    await new Promise<void>((resolve) =>
      blocker.listen(0, "127.0.0.1", resolve),
    )
    const port = (blocker.address() as import("node:net").AddressInfo).port
    try {
      const { r, calls } = reader()
      const proc = fakeProcess()
      const { runtime } = build(on(port), {
        database: r,
        ...fast,
        processSources: proc.sources,
      })
      await runtime.start()
      expect(runtime.listening).toBe(false)
      await sleep(300)
      expect(calls.transactions).toBe(0)
      expect(proc.calls.enable).toBe(0)
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()))
    }
  })
})

describe("the product is not affected by collectors", () => {
  const apiAnswers = async (ready: boolean) => {
    const api = new NodePreviewApiServer({
      handlePreviewRequest: () =>
        Promise.resolve({ status: 404, headers: {}, body: {} }),
      resolveRequester: () => ({ subject: "s", ip: "127.0.0.1" }),
      isReady: () => ready,
    })
    const port = (await api.listen({ port: 0 })).port
    try {
      const out: string[] = []
      for (const path of ["/healthz", "/readyz"]) {
        const response = await fetch(`http://127.0.0.1:${String(port)}${path}`)
        out.push(`${String(response.status)} ${await response.text()}`)
      }
      return out
    } finally {
      await api.close()
    }
  }
  it.each(["ok", "fail", "hang"] as const)(
    "/healthz and /readyz answer byte-identically while the shared collector is %s",
    async (mode) => {
      const baseline = [await apiAnswers(true), await apiAnswers(false)]
      const port = await freeLoopbackPort()
      const { r } = reader(mode)
      const { runtime } = build(on(port), {
        database: r,
        ...fast,
        processSources: fakeProcess().sources,
      })
      await runtime.start()
      await sleep(250)
      expect([await apiAnswers(true), await apiAnswers(false)]).toEqual(
        baseline,
      )
      await runtime.stop()
    },
  )
})
