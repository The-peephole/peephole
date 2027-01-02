import net from "node:net"
import { createServer as createHttpServer } from "node:http"
import type { Server } from "node:http"
import { afterEach, describe, expect, it, vi } from "vitest"

import { composeMetricsRuntime } from "../services/observability/metricsRuntime"
import type { MetricsRuntime } from "../services/observability/metricsRuntime"
import { NodePreviewApiServer } from "../services/preview-api/nodeHttpServer"
import { WORKER_LOG_SCHEMA } from "../services/preview-worker/workerLog"
import {
  createWorkerMetrics,
  type WorkerMetrics,
} from "../services/preview-worker/workerMetrics"
import { freeLoopbackPort } from "./support/serverCrashHarness"
import { parseExposition } from "./support/prometheusTextParser"

/** A real server factory that counts how often it is asked for a server. */
function countingFactory() {
  const calls = { count: 0 }
  const factory = ((...args: Parameters<typeof createHttpServer>) => {
    calls.count += 1
    return createHttpServer(...args)
  }) as typeof createHttpServer
  return { factory, calls }
}

const runtimes: MetricsRuntime[] = []
const opened: net.Server[] = []
afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.stop()))
  await Promise.all(
    opened
      .splice(0)
      .map(
        (server) =>
          new Promise<void>((resolve) => server.close(() => resolve())),
      ),
  )
})

const envOn = (
  port: number | string | undefined,
  extra: Record<string, string> = {},
) =>
  ({
    PEEPHOLE_METRICS: "1",
    ...(port === undefined ? {} : { PEEPHOLE_METRICS_PORT: String(port) }),
    ...extra,
  }) as NodeJS.ProcessEnv

function compose(
  env: NodeJS.ProcessEnv,
  overrides: Partial<Parameters<typeof composeMetricsRuntime>[0]> = {},
) {
  const lines: string[] = []
  const workerMetrics = createWorkerMetrics()
  const runtime = composeMetricsRuntime({
    env,
    otherPorts: [8787, 8788, 8790],
    workerMetrics,
    version: () => "0.3.1",
    log: (line) => lines.push(line),
    ...overrides,
  })
  runtimes.push(runtime)
  return { runtime, lines, workerMetrics }
}

async function scrape(port: number): Promise<{ status: number; text: string }> {
  const response = await fetch(`http://127.0.0.1:${String(port)}/metrics`)
  return { status: response.status, text: await response.text() }
}

const event = (fields: Record<string, unknown>) => ({
  schema: WORKER_LOG_SCHEMA,
  correlationId: "job-1",
  ...fields,
})

const refused = (port: number) =>
  new Promise<string>((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port })
    socket.once("connect", () => {
      socket.destroy()
      resolve("connected")
    })
    socket.once("error", (error: NodeJS.ErrnoException) =>
      resolve(error.code ?? "error"),
    )
  })

describe("off by default: nothing is created", () => {
  it("creates no server, no listener and no timer when the flag is not set", async () => {
    vi.useFakeTimers()
    const { factory: createServer, calls } = countingFactory()
    const port = await freeLoopbackPort()
    const { runtime, lines } = compose(
      { PEEPHOLE_METRICS_PORT: String(port) } as NodeJS.ProcessEnv,
      { serverOptions: { createServer } },
    )
    await runtime.start()
    await runtime.stop()
    expect(runtime.enabled).toBe(false)
    expect(runtime.listening).toBe(false)
    expect(calls.count).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
    expect(lines).toEqual([])
    vi.useRealTimers()
    expect(await refused(port)).toBe("ECONNREFUSED")
  })
  it.each(["", "0"])("PEEPHOLE_METRICS=%j is silently off", async (flag) => {
    const { factory: createServer, calls } = countingFactory()
    const { runtime, lines } = compose(
      {
        PEEPHOLE_METRICS: flag,
        PEEPHOLE_METRICS_PORT: "9100",
      } as NodeJS.ProcessEnv,
      { serverOptions: { createServer } },
    )
    await runtime.start()
    expect(calls.count).toBe(0)
    expect(lines).toEqual([])
  })
})

describe("a bad configuration leaves the product running without metrics", () => {
  it.each([
    [
      "a flag that is not exactly 1",
      { PEEPHOLE_METRICS: "true", PEEPHOLE_METRICS_PORT: "9100" },
      "FLAG_INVALID",
    ],
    ["no port", { PEEPHOLE_METRICS: "1" }, "PORT_MISSING"],
    [
      "an invalid port",
      { PEEPHOLE_METRICS: "1", PEEPHOLE_METRICS_PORT: "80" },
      "PORT_INVALID",
    ],
    [
      "the API port",
      { PEEPHOLE_METRICS: "1", PEEPHOLE_METRICS_PORT: "8787" },
      "PORT_CONFLICT",
    ],
    [
      "the artifact port",
      { PEEPHOLE_METRICS: "1", PEEPHOLE_METRICS_PORT: "8788" },
      "PORT_CONFLICT",
    ],
    [
      "the TLS-ask port",
      { PEEPHOLE_METRICS: "1", PEEPHOLE_METRICS_PORT: "8790" },
      "PORT_CONFLICT",
    ],
  ])(
    "%s: disabled with one fixed line, start and stop resolve",
    async (_label, env, problem) => {
      const { factory: createServer, calls } = countingFactory()
      const { runtime, lines } = compose(env as NodeJS.ProcessEnv, {
        serverOptions: { createServer },
      })
      await expect(runtime.start()).resolves.toBeUndefined()
      await expect(runtime.stop()).resolves.toBeUndefined()
      expect(runtime.enabled).toBe(false)
      expect(calls.count).toBe(0)
      expect(lines).toEqual([`[peephole] metrics disabled (reason=${problem})`])
    },
  )
  it("never puts the offending value in the log", async () => {
    const secret = "ghp_0123456789abcdef0123456789abcdef0123"
    const { lines } = compose(envOn(secret, { PEEPHOLE_GITHUB_TOKEN: secret }))
    expect(lines.join("\n")).not.toContain(secret)
  })
  it("does not throw for a hostile environment object or a throwing logger", async () => {
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error("boom")
        },
      },
    ) as NodeJS.ProcessEnv
    const { runtime } = compose(hostile)
    await expect(runtime.start()).resolves.toBeUndefined()
    const { runtime: other } = compose(envOn(undefined), {
      log: () => {
        throw new Error("logger broke")
      },
    })
    await expect(other.start()).resolves.toBeUndefined()
  })
  it("a port that is already taken keeps metrics off and the process running", async () => {
    const blocker = net.createServer()
    opened.push(blocker)
    await new Promise<void>((resolve) =>
      blocker.listen(0, "127.0.0.1", resolve),
    )
    const port = (blocker.address() as net.AddressInfo).port
    const { runtime, lines } = compose(envOn(port))
    await expect(runtime.start()).resolves.toBeUndefined()
    expect(runtime.enabled).toBe(true)
    expect(runtime.listening).toBe(false)
    expect(lines).toEqual([
      "[peephole] metrics listener not started (code=EADDRINUSE)",
    ])
    await expect(runtime.stop()).resolves.toBeUndefined()
  })
})

describe("the exposition", () => {
  it("serves the worker series and the module's own series in one body", async () => {
    const port = await freeLoopbackPort()
    const { runtime, lines, workerMetrics } = compose(envOn(port))
    await runtime.start()
    expect(runtime.listening).toBe(true)
    expect(lines).toEqual([
      `[peephole] metrics listening on http://127.0.0.1:${String(port)}/metrics (loopback only)`,
    ])
    workerMetrics.record(
      event({ event: "job_started", queueWaitMs: 40, queueWaitKnown: true }),
    )
    workerMetrics.record(
      event({ event: "job_failed", errorCode: "BUILD_FAILED", durationMs: 5 }),
    )

    const first = await scrape(port)
    expect(first.status).toBe(200)
    const families = parseExposition(first.text)
    expect(families).toHaveLength(14 + 4 + 4 + 22 + 10 + 1 + 3)
    const lineCount = first.text
      .split("\n")
      .filter((l) => l !== "" && !l.startsWith("#")).length
    // no collector has run yet: only the always-present series (the 9 collector run counters are real zeros)
    expect(lineCount).toBe(188 + 3 + 1 + 198 + 15 + 29 + 54 + 19)
    expect(first.text).toContain("peephole_worker_jobs_started_total 1\n")
    expect(first.text).toContain(
      'peephole_worker_job_errors_total{code="BUILD_FAILED"} 1\n',
    )
    expect(first.text).toContain('peephole_build_info{version="0.3.1"} 1\n')
    // the first body is rendered before the scrape is counted
    expect(first.text).toContain("peephole_metrics_scrapes_total 0\n")
    const second = await scrape(port)
    expect(second.text).toContain("peephole_metrics_scrapes_total 1\n")
    expect(second.text).toContain("peephole_metrics_scrape_errors_total 0\n")
  })
  it("exposes an invalid version as unknown, never as free text", async () => {
    for (const version of ["1.0/evil", "x".repeat(60), undefined, 5, "a b"]) {
      const port = await freeLoopbackPort()
      const { runtime } = compose(envOn(port), { version: () => version })
      await runtime.start()
      const body = (await scrape(port)).text
      expect(body).toContain('peephole_build_info{version="unknown"} 1\n')
      await runtime.stop()
    }
  })
  it("shows no environment value, path or identifier", async () => {
    const port = await freeLoopbackPort()
    const secrets = [
      "ghp_0123456789abcdef0123456789abcdef0123",
      "/var/lib/peephole/jobs",
      "postgres://u:p@127.0.0.1:5434/db",
    ]
    const { runtime, lines, workerMetrics } = compose(
      envOn(port, {
        PEEPHOLE_GITHUB_TOKEN: secrets[0] as string,
        PEEPHOLE_DATABASE_URL: secrets[2] as string,
        PEEPHOLE_GVISOR_BUNDLES_DIR: secrets[1] as string,
      }),
    )
    await runtime.start()
    for (const secret of secrets) {
      workerMetrics.record(
        event({ event: "job_failed", errorCode: secret, durationMs: 1 }),
      )
      workerMetrics.record({
        schema: WORKER_LOG_SCHEMA,
        event: "job_started",
        correlationId: secret,
        queueWaitKnown: false,
      })
    }
    const body = (await scrape(port)).text
    for (const secret of secrets) {
      expect(body).not.toContain(secret)
      expect(lines.join("\n")).not.toContain(secret)
    }
  })
})

describe("failures stay inside the metrics endpoint", () => {
  it("a throwing worker snapshot gives that scrape a 500 and nothing else; the next scrape recovers and counts it", async () => {
    const port = await freeLoopbackPort()
    let broken = true
    const real = createWorkerMetrics()
    const flaky: Pick<WorkerMetrics, "snapshot"> = {
      snapshot() {
        if (broken) throw new Error("secret /var/lib/peephole")
        return real.snapshot()
      },
    }
    const { runtime } = compose(envOn(port), { workerMetrics: flaky })
    await runtime.start()
    const bad = await scrape(port)
    expect(bad.status).toBe(500)
    expect(bad.text).toBe("metrics unavailable\n")
    broken = false
    const good = await scrape(port)
    expect(good.status).toBe(200)
    expect(good.text).toContain("peephole_metrics_scrape_errors_total 1\n")
    expect(good.text).toContain("peephole_metrics_render_rejected_total 1\n")
    expect(good.text).toContain("peephole_metrics_scrapes_total 0\n")
  })
  it("a garbage worker snapshot makes its families unknown but is still a complete 200", async () => {
    const port = await freeLoopbackPort()
    const { runtime } = compose(envOn(port), {
      workerMetrics: { snapshot: () => ({ nonsense: true }) as never },
    })
    await runtime.start()
    const response = await scrape(port)
    expect(response.status).toBe(200)
    const families = parseExposition(response.text)
    expect(families).toHaveLength(58)
    expect(
      families.find((f) => f.name === "peephole_worker_jobs_started_total")
        ?.samples,
    ).toEqual([])
    expect(response.text).toContain('peephole_build_info{version="0.3.1"} 1\n')
  })
  it("a listener error while running is logged once and does not throw", async () => {
    const port = await freeLoopbackPort()
    let created: Server | undefined
    const { runtime, lines } = compose(envOn(port), {
      serverOptions: {
        createServer: ((...args: Parameters<typeof createHttpServer>) => {
          created = createHttpServer(...args)
          return created
        }) as typeof createHttpServer,
      },
    })
    await runtime.start()
    expect(() => {
      created?.emit("error", Object.assign(new Error("x"), { code: "EMFILE" }))
      created?.emit("error", Object.assign(new Error("y"), { code: "EMFILE" }))
    }).not.toThrow()
    expect(lines.filter((l) => l.includes("listener error"))).toEqual([
      "[peephole] metrics listener error (code=EMFILE)",
    ])
    expect((await scrape(port)).status).toBe(200)
  })
})

describe("/healthz and /readyz do not change, whatever the metrics endpoint does", () => {
  const apiAnswers = async (apiPort: number) => {
    const out: Record<string, string> = {}
    for (const path of ["/healthz", "/readyz", "/metrics"]) {
      const response = await fetch(`http://127.0.0.1:${String(apiPort)}${path}`)
      out[path] = `${String(response.status)} ${await response.text()}`
    }
    return out
  }
  const apiServer = (ready: boolean) =>
    new NodePreviewApiServer({
      handlePreviewRequest: () =>
        Promise.resolve({
          status: 404,
          body: {
            error: { code: "NOT_FOUND", message: "Endpoint not found." },
          },
          headers: {},
        }) as never,
      resolveRequester: () => ({ subject: "s", ip: "127.0.0.1" }),
      isReady: () => ready,
    })

  it("gives byte-identical answers with metrics off, on, failing and with a held connection, and never serves /metrics on the API port", async () => {
    const baselineServer = apiServer(true)
    const apiPort = (await baselineServer.listen({ port: 0 })).port
    const baseline = await apiAnswers(apiPort)
    await baselineServer.close()
    expect(baseline["/healthz"]).toBe('200 {"ok":true}')
    expect(baseline["/readyz"]).toBe('200 {"ready":true}')
    expect(baseline["/metrics"]?.startsWith("404 ")).toBe(true)

    for (const condition of ["on", "failing", "held"] as const) {
      const metricsPort = await freeLoopbackPort()
      const failing: Pick<WorkerMetrics, "snapshot"> = {
        snapshot() {
          throw new Error("boom")
        },
      }
      const { runtime } = compose(
        envOn(metricsPort),
        condition === "failing" ? { workerMetrics: failing } : {},
      )
      await runtime.start()
      let held: net.Socket | undefined
      if (condition === "held") {
        held = net.connect({ host: "127.0.0.1", port: metricsPort })
        held.on("error", () => undefined)
        held.write("GET /metrics HTTP/1.1\r\nHost: 127.0.0.1:")
      }
      if (condition === "failing")
        expect((await scrape(metricsPort)).status).toBe(500)
      const api = apiServer(true)
      const port = (await api.listen({ port: 0 })).port
      expect(port).not.toBe(metricsPort)
      expect(await apiAnswers(port)).toEqual(baseline)
      await api.close()
      held?.destroy()
      await runtime.stop()
    }
  })
  it("keeps a not-ready answer exactly as it is while metrics run", async () => {
    const metricsPort = await freeLoopbackPort()
    const { runtime } = compose(envOn(metricsPort))
    await runtime.start()
    const api = apiServer(false)
    const port = (await api.listen({ port: 0 })).port
    const response = await fetch(`http://127.0.0.1:${String(port)}/readyz`)
    expect(response.status).toBe(503)
    expect(await response.text()).toBe('{"ready":false}')
    await api.close()
  })
})

describe("shutdown reclaims the listener", () => {
  it("closes the port, is idempotent and bounded, and a later start does not revive it", async () => {
    const port = await freeLoopbackPort()
    const { runtime, lines } = compose(envOn(port))
    await runtime.start()
    expect((await scrape(port)).status).toBe(200)
    const startedAt = Date.now()
    await runtime.stop()
    await runtime.stop()
    expect(Date.now() - startedAt).toBeLessThan(2500)
    expect(runtime.listening).toBe(false)
    expect(await refused(port)).toBe("ECONNREFUSED")
    const again = net.createServer()
    opened.push(again)
    await new Promise<void>((resolve, reject) => {
      again.once("error", reject)
      again.listen(port, "127.0.0.1", resolve)
    })
    await runtime.start()
    expect(runtime.listening).toBe(false)
    expect(lines[lines.length - 1]).toBe(
      "[peephole] metrics listener not started (code=ALREADY_STARTED)",
    )
  })
})

describe("a disabled runtime reads nothing", () => {
  it.each([
    ["unset", {}],
    ["off", { PEEPHOLE_METRICS: "0", PEEPHOLE_METRICS_PORT: "9100" }],
    ["bad flag", { PEEPHOLE_METRICS: "yes", PEEPHOLE_METRICS_PORT: "9100" }],
    ["missing port", { PEEPHOLE_METRICS: "1" }],
    ["invalid port", { PEEPHOLE_METRICS: "1", PEEPHOLE_METRICS_PORT: "22" }],
    ["port conflict", { PEEPHOLE_METRICS: "1", PEEPHOLE_METRICS_PORT: "8787" }],
  ])("%s: the version provider is never called", async (_label, env) => {
    const version = vi.fn(() => "0.3.1")
    const { runtime } = compose(env as NodeJS.ProcessEnv, { version })
    await runtime.start()
    await runtime.stop()
    expect(version).not.toHaveBeenCalled()
  })
  it("a throwing version provider keeps metrics off with a fixed line", async () => {
    const port = await freeLoopbackPort()
    const { runtime, lines } = compose(envOn(port), {
      version: () => {
        throw new Error("/secret/path")
      },
    })
    await runtime.start()
    expect(runtime.enabled).toBe(false)
    expect(lines).toEqual(["[peephole] metrics disabled (reason=INTERNAL)"])
  })
  it("an enabled runtime asks for the version exactly once, at composition", async () => {
    const port = await freeLoopbackPort()
    const version = vi.fn(() => "0.3.1")
    const { runtime } = compose(envOn(port), { version })
    await runtime.start()
    await scrape(port)
    await scrape(port)
    expect(version).toHaveBeenCalledTimes(1)
  })
})

describe("start and stop race without blocking the product", () => {
  function delayed() {
    const held: { release?: () => void } = {}
    const factory = ((...args: Parameters<typeof createHttpServer>) => {
      const real = createHttpServer(...args)
      const realListen = real.listen.bind(real) as (...a: unknown[]) => Server
      ;(real as unknown as { listen: (...a: unknown[]) => Server }).listen = (
        ...a: unknown[]
      ) => {
        held.release = () => void realListen(...a)
        return real
      }
      return real
    }) as typeof createHttpServer
    return { factory, held }
  }
  it("a start that never completes resolves after the bound with a fixed line, never throws", async () => {
    const { factory } = delayed()
    const port = await freeLoopbackPort()
    const { runtime, lines } = compose(envOn(port), {
      serverOptions: { createServer: factory, limits: { startTimeoutMs: 80 } },
    })
    await expect(runtime.start()).resolves.toBeUndefined()
    expect(runtime.listening).toBe(false)
    expect(lines).toEqual([
      "[peephole] metrics listener not started (code=START_TIMEOUT)",
    ])
    await expect(runtime.stop()).resolves.toBeUndefined()
  })
  it("stop() during a pending start returns at once, and the late listen callback opens nothing", async () => {
    const { factory, held } = delayed()
    const port = await freeLoopbackPort()
    const { runtime, lines } = compose(envOn(port), {
      serverOptions: { createServer: factory },
    })
    const starting = runtime.start()
    const begun = Date.now()
    await runtime.stop()
    await starting
    expect(Date.now() - begun).toBeLessThan(1000)
    held.release?.()
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(runtime.listening).toBe(false)
    expect(await refused(port)).toBe("ECONNREFUSED")
    expect(lines).toEqual([
      "[peephole] metrics listener not started (code=STOPPED)",
    ])
  })
})

describe("request observers of the runtime (M3)", () => {
  it("are undefined when metrics are off or misconfigured, so nothing can be attached", () => {
    for (const env of [
      {},
      { PEEPHOLE_METRICS: "0", PEEPHOLE_METRICS_PORT: "9100" },
      { PEEPHOLE_METRICS: "true", PEEPHOLE_METRICS_PORT: "9100" },
      { PEEPHOLE_METRICS: "1" },
      { PEEPHOLE_METRICS: "1", PEEPHOLE_METRICS_PORT: "8787" },
    ]) {
      const { runtime } = compose(env as NodeJS.ProcessEnv)
      expect(runtime.http).toBeUndefined()
      expect(runtime.admission).toBeUndefined()
    }
  })
  it("feed the same registry the scrape reads, and the exposition stays strict (362 always-present series before any collector value)", async () => {
    const port = await freeLoopbackPort()
    const { runtime } = compose(envOn(port))
    await runtime.start()
    expect(runtime.http).toBeDefined()
    runtime.http?.started()
    runtime.http?.completed({
      method: "POST",
      url: "/v1/preview-jobs",
      status: 202,
      durationSeconds: 0.04,
    })
    runtime.admission?.record("created_miss")
    runtime.admission?.record("replay")
    runtime.http?.started() // still in flight during the scrape
    const response = await scrape(port)
    expect(response.status).toBe(200)
    expect(response.text).toContain(
      'peephole_http_requests_total{route="preview_jobs_create",status_class="2xx"} 1\n',
    )
    expect(response.text).toContain(
      'peephole_admission_total{family="static",result="created_miss"} 1\n',
    )
    expect(response.text).toContain(
      'peephole_admission_total{family="static",result="replay"} 1\n',
    )
    expect(response.text).toContain("peephole_http_requests_in_flight 1\n")
    expect(parseExposition(response.text)).toHaveLength(
      14 + 4 + 4 + 22 + 10 + 1 + 3,
    )
    const lines = response.text
      .split("\n")
      .filter((l) => l !== "" && !l.startsWith("#")).length
    expect(lines).toBe(507)
  })
})
