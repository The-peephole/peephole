import { afterEach, describe, expect, it, vi } from "vitest"

import type { HostDiskSource } from "../services/observability/hostCollectors"
import { composeMetricsRuntime } from "../services/observability/metricsRuntime"
import type { MetricsRuntime } from "../services/observability/metricsRuntime"
import type { ProcessSources } from "../services/observability/processCollector"
import { NodePreviewApiServer } from "../services/preview-api/nodeHttpServer"
import { createWorkerMetrics } from "../services/preview-worker/workerMetrics"
import { parseExposition } from "./support/prometheusTextParser"
import { freeLoopbackPort } from "./support/serverCrashHarness"

const runtimes: MetricsRuntime[] = []
afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(runtimes.splice(0).map((r) => r.stop()))
})
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const on = (port: number) =>
  ({
    PEEPHOLE_METRICS: "1",
    PEEPHOLE_METRICS_PORT: String(port),
  }) as NodeJS.ProcessEnv

function hostSources(mode: "ok" | "fail" | "hang" = "ok") {
  const calls = {
    reservation: 0,
    headroom: 0,
    outside: 0,
    leases: 0,
    aborted: 0,
  }
  const disk: HostDiskSource = {
    readAllocationReservation: async () => {
      calls.reservation += 1
      if (mode === "fail") throw new Error("statfs failed /secret/path")
      if (mode === "hang") return new Promise(() => undefined)
      return {
        allocations: 3,
        reservedOutsideBytes: 4_096,
        freeBytes: 9_000_000,
      }
    },
    readAdmissionHeadroom: async () => {
      calls.headroom += 1
      return false // the allocator refuses: a real 0
    },
  }
  return {
    calls,
    host: {
      sandbox: {
        disk,
        expectedOutsideBytes: async () => ((calls.outside += 1), 100),
      },
      network: {
        countLeases: async () => ((calls.leases += 1), 5),
        poolCapacity: 16_384,
      },
      maintenanceAgeSeconds: () => 42,
    },
  }
}

function fakeProcess(): ProcessSources {
  return {
    rssBytes: () => 5_000_000,
    heapUsedBytes: () => 2_000_000,
    uptimeSeconds: () => 12,
    loops: {},
    eventLoop: {
      read: () => ({ p50: 0.001, p99: 0.002, max: 0.003 }),
      reset() {},
      enable() {},
      disable() {},
    },
    maintenanceAgeSeconds: () => 42,
  }
}

function build(
  env: NodeJS.ProcessEnv,
  host: ReturnType<typeof hostSources>["host"],
  extra: Record<string, unknown> = {},
) {
  const runtime = composeMetricsRuntime({
    env,
    otherPorts: [],
    workerMetrics: createWorkerMetrics(),
    version: () => "0.3.1",
    log: () => undefined,
    collectors: {
      host,
      intervalMs: 100,
      timeoutMs: 50,
      processSources: fakeProcess(),
      ...extra,
    },
  })
  runtimes.push(runtime)
  return runtime
}
const scrape = async (port: number) =>
  (await fetch(`http://127.0.0.1:${String(port)}/metrics`)).text()
const valueOf = (text: string, series: string): number | undefined => {
  const line = text.split("\n").find((l) => l.startsWith(`${series} `))
  return line === undefined ? undefined : Number(line.slice(series.length + 1))
}
async function eventually(
  read: () => Promise<string>,
  done: (t: string) => boolean,
  ms = 4_000,
) {
  const deadline = Date.now() + ms
  let last = await read()
  while (!done(last) && Date.now() < deadline) {
    await sleep(25)
    last = await read()
  }
  return last
}

describe("host collectors and observers inside the metrics runtime", () => {
  it("publish the host gauges, freshness of both host collectors and the maintenance tick age in one strict exposition", async () => {
    const port = await freeLoopbackPort()
    const { host } = hostSources()
    const runtime = build(on(port), host)
    await runtime.start()
    const text = await eventually(
      () => scrape(port),
      (t) =>
        valueOf(
          t,
          'peephole_collector_last_run_ok{collector="host_sandbox"}',
        ) === 1 &&
        valueOf(
          t,
          'peephole_collector_last_run_ok{collector="host_network"}',
        ) === 1 &&
        t.includes("peephole_maintenance_tick_age_seconds"),
    )
    expect(parseExposition(text)).toHaveLength(55)
    expect(valueOf(text, "peephole_host_sandbox_allocations")).toBe(3)
    expect(valueOf(text, "peephole_host_sandbox_reserved_outside_bytes")).toBe(
      4_096,
    )
    expect(valueOf(text, "peephole_host_bundles_free_bytes")).toBe(9_000_000)
    expect(valueOf(text, "peephole_host_disk_admission_headroom")).toBe(0) // refused by the allocator: a real 0
    expect(valueOf(text, "peephole_host_network_leases")).toBe(5)
    expect(valueOf(text, "peephole_host_network_pool_capacity")).toBe(16_384)
    expect(valueOf(text, "peephole_maintenance_tick_age_seconds")).toBe(42)
    for (const c of ["host_sandbox", "host_network"]) {
      expect(
        valueOf(
          text,
          `peephole_collector_runs_total{collector="${c}",result="ok"}`,
        ),
      ).toBeGreaterThanOrEqual(1)
      expect(
        valueOf(text, `peephole_collector_age_seconds{collector="${c}"}`),
      ).toBeGreaterThanOrEqual(0)
    }
    expect(
      text.split("\n").filter((l) => l !== "" && !l.startsWith("#")).length,
    ).toBeLessThanOrEqual(565)
    expect(text).not.toContain("statfs failed")
  })

  it("the observers feed the same registry: admission and the maintenance counters appear in the next scrape", async () => {
    const port = await freeLoopbackPort()
    const { host } = hostSources()
    const runtime = build(on(port), host)
    await runtime.start()
    expect(runtime.sandbox).toBeDefined()
    runtime.sandbox?.record("admitted")
    runtime.sandbox?.record("refused_disk")
    runtime.maintenance?.ran("container", "ok")
    runtime.maintenance?.reaped("container", 4)
    runtime.maintenance?.ran("network", "error")
    const text = await scrape(port)
    expect(
      valueOf(text, 'peephole_host_sandbox_admission_total{result="admitted"}'),
    ).toBe(1)
    expect(
      valueOf(
        text,
        'peephole_host_sandbox_admission_total{result="refused_disk"}',
      ),
    ).toBe(1)
    expect(
      valueOf(text, 'peephole_host_sandbox_admission_total{result="failed"}'),
    ).toBe(0)
    expect(
      valueOf(
        text,
        'peephole_maintenance_runs_total{task="container",result="ok"}',
      ),
    ).toBe(1)
    expect(
      valueOf(
        text,
        'peephole_maintenance_runs_total{task="network",result="error"}',
      ),
    ).toBe(1)
    expect(
      valueOf(text, 'peephole_maintenance_reaped_total{task="container"}'),
    ).toBe(4)
    expect(text).not.toContain(
      'peephole_maintenance_reaped_total{task="network"}',
    )
  })

  it("the scrape never reads the host: only the timer does", async () => {
    const port = await freeLoopbackPort()
    const { host, calls } = hostSources()
    const runtime = build(on(port), host, {
      runner: { initialDelayMs: 3_600_000 },
    })
    await runtime.start()
    for (let i = 0; i < 40; i += 1) await scrape(port)
    expect(calls).toEqual({
      reservation: 0,
      headroom: 0,
      outside: 0,
      leases: 0,
      aborted: 0,
    })
  })

  it("a failing host read costs the values and a counter, never a scrape or a zero; the other collectors go on", async () => {
    const port = await freeLoopbackPort()
    const { host } = hostSources("fail")
    const runtime = build(on(port), host)
    await runtime.start()
    const text = await eventually(
      () => scrape(port),
      (t) =>
        (valueOf(
          t,
          'peephole_collector_runs_total{collector="host_sandbox",result="error"}',
        ) ?? 0) >= 2,
    )
    expect(
      valueOf(text, 'peephole_collector_last_run_ok{collector="host_sandbox"}'),
    ).toBe(0)
    expect(valueOf(text, "peephole_host_sandbox_allocations")).toBeUndefined()
    expect(
      valueOf(text, "peephole_host_disk_admission_headroom"),
    ).toBeUndefined()
    expect(
      valueOf(text, 'peephole_collector_age_seconds{collector="host_sandbox"}'),
    ).toBeUndefined()
    expect(
      valueOf(text, 'peephole_collector_last_run_ok{collector="host_network"}'),
    ).toBe(1)
    expect(valueOf(text, "peephole_host_network_leases")).toBe(5)
    expect(text).not.toContain("statfs failed")
  })

  it("a read that never completes is one timeout, no second read, and shutdown is bounded", async () => {
    const port = await freeLoopbackPort()
    const { host, calls } = hostSources("hang")
    const runtime = build(on(port), host, { runner: { stopWaitMs: 200 } })
    await runtime.start()
    await sleep(700)
    const text = await scrape(port)
    expect(
      valueOf(
        text,
        'peephole_collector_runs_total{collector="host_sandbox",result="timeout"}',
      ),
    ).toBe(1)
    expect(calls.reservation).toBe(1)
    const begun = Date.now()
    await runtime.stop()
    expect(Date.now() - begun).toBeLessThan(1_500)
  })
})

describe("metrics off: no host collector, no host observer", () => {
  it.each([
    ["unset", {}],
    ["off", { PEEPHOLE_METRICS: "0", PEEPHOLE_METRICS_PORT: "9100" }],
    ["bad flag", { PEEPHOLE_METRICS: "true", PEEPHOLE_METRICS_PORT: "9100" }],
  ])(
    "%s: the observers are undefined, no timer exists and the host is never read",
    async (_label, env) => {
      vi.useFakeTimers()
      const { host, calls } = hostSources()
      const runtime = build(env as NodeJS.ProcessEnv, host)
      expect(runtime.sandbox).toBeUndefined()
      expect(runtime.maintenance).toBeUndefined()
      await runtime.start()
      await vi.advanceTimersByTimeAsync(120_000)
      expect(vi.getTimerCount()).toBe(0)
      expect(calls).toEqual({
        reservation: 0,
        headroom: 0,
        outside: 0,
        leases: 0,
        aborted: 0,
      })
      await runtime.stop()
    },
  )
})

describe("the product is not affected", () => {
  it.each(["ok", "fail", "hang"] as const)(
    "/healthz and /readyz answer byte-identically while the host collectors are %s",
    async (mode) => {
      const answers = async (ready: boolean) => {
        const api = new NodePreviewApiServer({
          handlePreviewRequest: () =>
            Promise.resolve({ status: 404, headers: {}, body: {} }),
          resolveRequester: () => ({ subject: "s", ip: "127.0.0.1" }),
          isReady: () => ready,
        })
        const p = (await api.listen({ port: 0 })).port
        try {
          const out: string[] = []
          for (const path of ["/healthz", "/readyz"]) {
            const r = await fetch(`http://127.0.0.1:${String(p)}${path}`)
            out.push(`${String(r.status)} ${await r.text()}`)
          }
          return out
        } finally {
          await api.close()
        }
      }
      const baseline = [await answers(true), await answers(false)]
      const port = await freeLoopbackPort()
      const runtime = build(on(port), hostSources(mode).host)
      await runtime.start()
      await sleep(250)
      expect([await answers(true), await answers(false)]).toEqual(baseline)
    },
  )
})
