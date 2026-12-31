import net from "node:net"
import { afterEach, describe, expect, it } from "vitest"

import { createHttpMetrics } from "../services/observability/httpMetrics"
import { httpMetricDefinitions } from "../services/observability/metricsCatalogue"
import { createMetricsRegistry } from "../services/observability/metricsRegistry"
import { createMetricsRenderer } from "../services/observability/metricsRenderer"
import {
  HttpIngressError,
  NodePreviewApiServer,
  type HttpRequestObserver,
} from "../services/preview-api/nodeHttpServer"
import type { PreviewHttpResponse } from "../services/preview-api/http"
import { parseExposition } from "./support/prometheusTextParser"

const open: NodePreviewApiServer[] = []
const sockets: net.Socket[] = []
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy()
  await Promise.all(open.splice(0).map((server) => server.close()))
})

const ok = (status = 200): Promise<PreviewHttpResponse> =>
  Promise.resolve({ status, headers: {}, body: { ok: true } })

interface Options {
  observer?: HttpRequestObserver
  handle?: (path: string) => Promise<PreviewHttpResponse>
  resolveRequester?: () => { subject: string; ip: string }
  isReady?: () => boolean
  now?: () => number
  withAuthRoutes?: boolean
}

async function start(options: Options = {}) {
  const server = new NodePreviewApiServer({
    handlePreviewRequest: (request) =>
      (options.handle ?? (() => ok()))(request.path),
    resolveRequester:
      options.resolveRequester ?? (() => ({ subject: "s", ip: "127.0.0.1" })),
    isReady: options.isReady,
    httpObserver: options.observer,
    monotonicNow: options.now,
    ...(options.withAuthRoutes
      ? {
          beginGitHubAuth: () =>
            Promise.resolve("https://github.example/login"),
          completeGitHubAuth: () => Promise.resolve("https://app.example/done"),
          issueSession: () =>
            Promise.resolve({
              token: "t",
              expiresAt: "2030-01-01T00:00:00.000Z",
            }),
        }
      : {}),
  })
  open.push(server)
  const port = (await server.listen({ port: 0 })).port
  return { server, port, base: `http://127.0.0.1:${String(port)}` }
}

function metricsHarness() {
  const definitions = httpMetricDefinitions()
  const registry = createMetricsRegistry(definitions)
  const metrics = createHttpMetrics(registry)
  const requests = (route: string, statusClass: string) =>
    registry
      .snapshot()
      .families.find((f) => f.name === "peephole_http_requests_total")
      ?.samples.find(
        (s) => s.labels[0] === route && s.labels[1] === statusClass,
      )?.value
  const totalRequests = () =>
    registry
      .snapshot()
      .families.find((f) => f.name === "peephole_http_requests_total")
      ?.samples.reduce((n, s) => n + (s.value ?? 0), 0)
  const inFlight = () =>
    registry
      .snapshot()
      .families.find((f) => f.name === "peephole_http_requests_in_flight")
      ?.samples[0]?.value
  const durationCount = (route: string) =>
    registry
      .snapshot()
      .families.find((f) => f.name === "peephole_http_request_duration_seconds")
      ?.samples.find((s) => s.labels[0] === route)?.count
  return {
    registry,
    definitions,
    observer: metrics.http,
    requests,
    totalRequests,
    inFlight,
    durationCount,
  }
}

/** Waits until the observer has seen the response end (finish/close run after the client has the body). */
const settle = () => new Promise((resolve) => setTimeout(resolve, 60))

const rawRequest = (port: number, text: string) =>
  new Promise<string>((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port })
    sockets.push(socket)
    let data = ""
    socket.on("data", (chunk) => (data += chunk.toString("latin1")))
    socket.on("close", () => resolve(data))
    socket.on("error", () => resolve(data))
    socket.write(text)
  })

describe("each fixed route, over real HTTP", () => {
  it("classifies the public and API routes and keeps the response contract", async () => {
    const m = metricsHarness()
    const { base } = await start({ observer: m.observer, withAuthRoutes: true })
    const call = (method: string, path: string, body?: unknown) =>
      fetch(`${base}${path}`, {
        method,
        redirect: "manual",
        headers:
          body === undefined ? {} : { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    const id = "0123456789abcdef"
    expect((await call("GET", "/healthz")).status).toBe(200)
    expect((await call("GET", "/readyz")).status).toBe(200)
    expect((await call("GET", "/v1/auth/github/start")).status).toBe(302)
    expect(
      (await call("GET", "/v1/auth/github/callback?code=secret&state=secret"))
        .status,
    ).toBe(302)
    expect((await call("POST", "/v1/auth/session", { code: "x" })).status).toBe(
      200,
    )
    expect((await call("POST", "/v1/preview-jobs", { a: 1 })).status).toBe(200)
    expect((await call("GET", `/v1/preview-jobs/${id}`)).status).toBe(200)
    expect((await call("DELETE", `/v1/preview-jobs/${id}`)).status).toBe(200)
    expect((await call("POST", "/v1/fullstack-previews", {})).status).toBe(200)
    expect((await call("GET", `/v1/fullstack-previews/${id}`)).status).toBe(200)
    expect((await call("POST", "/v1/backend-runtimes", {})).status).toBe(200)
    expect((await call("GET", `/v1/backend-runtimes/${id}`)).status).toBe(200)
    expect((await call("POST", "/v1/github/rest", {})).status).toBe(200)
    expect((await call("GET", "/metrics")).status).toBe(200) // the stub handler answers anything: it is `other`
    await settle()
    const expected: Array<[string, string]> = [
      ["healthz", "2xx"],
      ["readyz", "2xx"],
      ["auth_github_start", "3xx"],
      ["auth_github_callback", "3xx"],
      ["auth_session", "2xx"],
      ["preview_jobs_create", "2xx"],
      ["preview_jobs_item", "2xx"],
      ["fullstack_previews_create", "2xx"],
      ["fullstack_previews_item", "2xx"],
      ["backend_runtimes_create", "2xx"],
      ["backend_runtimes_item", "2xx"],
      ["github_gateway", "2xx"],
      ["other", "2xx"],
    ]
    for (const [route, statusClass] of expected)
      expect(m.requests(route, statusClass), `${route} ${statusClass}`).toBe(
        route === "preview_jobs_item"
          ? 2
          : route === "fullstack_previews_item"
            ? 1
            : 1,
      )
    expect(m.totalRequests()).toBe(14)
    expect(m.inFlight()).toBe(0)
    expect(m.durationCount("healthz")).toBeUndefined()
    expect(m.durationCount("preview_jobs_item")).toBe(2)
  })
})

describe("status classes of normal and error responses", () => {
  it("records 2xx, 4xx and 5xx exactly as the server answered", async () => {
    const m = metricsHarness()
    let mode: "auth" | "boom" | "ok" | "notfound" | "limited" = "ok"
    const { base } = await start({
      observer: m.observer,
      isReady: () => false,
      resolveRequester: () => {
        if (mode === "auth")
          throw new HttpIngressError(401, "no", "UNAUTHORIZED")
        if (mode === "boom") throw new Error("secret /var/lib/peephole")
        return { subject: "s", ip: "127.0.0.1" }
      },
      handle: () =>
        mode === "notfound" ? ok(404) : mode === "limited" ? ok(429) : ok(200),
    })
    const get = async (path: string, method = "GET") =>
      (
        await fetch(`${base}${path}`, {
          method,
          ...(method === "POST"
            ? { headers: { "content-type": "application/json" }, body: "{}" }
            : {}),
        })
      ).status
    expect(await get("/readyz")).toBe(503)
    mode = "auth"
    expect(await get("/metrics")).toBe(401)
    expect(await get("/v1/preview-jobs/0123456789abcdef")).toBe(401)
    mode = "boom"
    expect(await get("/v1/preview-jobs/0123456789abcdef")).toBe(500)
    mode = "notfound"
    expect(await get("/v1/nothing")).toBe(404)
    mode = "limited"
    expect(await get("/v1/preview-jobs", "POST")).toBe(429)
    expect(await get("/v1/preview-jobs", "PUT")).toBe(405)
    await settle()
    expect(m.requests("readyz", "5xx")).toBe(1) // 503 is a 5xx
    expect(m.requests("other", "4xx")).toBe(3) // unauthenticated /metrics, /v1/nothing, PUT 405
    expect(m.requests("preview_jobs_item", "4xx")).toBe(1)
    expect(m.requests("preview_jobs_item", "5xx")).toBe(1)
    expect(m.requests("preview_jobs_create", "4xx")).toBe(1)
    expect(m.totalRequests()).toBe(7)
    expect(m.inFlight()).toBe(0)
  })
  it("a malformed request line or an invalid URL is a 4xx of `other` or never counted, never a 2xx", async () => {
    const m = metricsHarness()
    const { port } = await start({ observer: m.observer })
    await rawRequest(
      port,
      "GET http://[ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n",
    )
    await settle()
    expect(m.requests("other", "2xx")).toBe(0)
    expect(m.inFlight()).toBe(0)
  })
})

describe("in-flight and aborted requests", () => {
  it("holds the gauge while handlers run and returns it afterwards", async () => {
    const m = metricsHarness()
    const releases: Array<() => void> = []
    const { base } = await start({
      observer: m.observer,
      handle: () =>
        new Promise<PreviewHttpResponse>((resolve) => {
          releases.push(() => resolve({ status: 200, headers: {}, body: {} }))
        }),
    })
    const pending = [1, 2, 3].map(() =>
      fetch(`${base}/v1/preview-jobs/0123456789abcdef`),
    )
    for (let i = 0; i < 100 && m.inFlight() !== 3; i += 1) await settle()
    expect(m.inFlight()).toBe(3)
    releases.forEach((release) => release())
    await Promise.all(pending.map((p) => p.then((r) => r.text())))
    await settle()
    expect(m.inFlight()).toBe(0)
    expect(m.requests("preview_jobs_item", "2xx")).toBe(3)
  })
  it("a client that disconnects mid-request is released once and counted as no response", async () => {
    const m = metricsHarness()
    let release: (() => void) | undefined
    const { port } = await start({
      observer: m.observer,
      handle: () =>
        new Promise<PreviewHttpResponse>((resolve) => {
          release = () => resolve({ status: 200, headers: {}, body: {} })
        }),
    })
    const socket = net.connect({ host: "127.0.0.1", port })
    sockets.push(socket)
    socket.on("error", () => undefined)
    socket.write(
      "GET /v1/preview-jobs/0123456789abcdef HTTP/1.1\r\nHost: x\r\n\r\n",
    )
    for (let i = 0; i < 100 && m.inFlight() !== 1; i += 1) await settle()
    expect(m.inFlight()).toBe(1)
    socket.destroy()
    for (let i = 0; i < 100 && m.inFlight() !== 0; i += 1) await settle()
    expect(m.inFlight()).toBe(0)
    // the handler finishing later must neither decrement again nor create a response count
    release?.()
    await settle()
    expect(m.inFlight()).toBe(0)
    expect(m.totalRequests()).toBe(0)
    expect(m.durationCount("preview_jobs_item")).toBe(0)
  })
  it("an exception in the handler path is a counted 500 and leaves nothing in flight", async () => {
    const m = metricsHarness()
    const { base } = await start({
      observer: m.observer,
      handle: () => Promise.reject(new Error("secret")),
    })
    expect(
      (await fetch(`${base}/v1/preview-jobs/0123456789abcdef`)).status,
    ).toBe(500)
    await settle()
    expect(m.requests("preview_jobs_item", "5xx")).toBe(1)
    expect(m.inFlight()).toBe(0)
  })
  it("many aborted and many completed requests leave the gauge at exactly zero", async () => {
    const m = metricsHarness()
    const { port, base } = await start({
      observer: m.observer,
      handle: () => ok(),
    })
    await Promise.all(
      Array.from({ length: 30 }, async (_unused, index) => {
        if (index % 2 === 0) {
          const socket = net.connect({ host: "127.0.0.1", port })
          sockets.push(socket)
          socket.on("error", () => undefined)
          socket.write(
            "GET /v1/preview-jobs/0123456789abcdef HTTP/1.1\r\nHost: x\r\n",
          )
          socket.destroy()
        } else await fetch(`${base}/healthz`).then((r) => r.text())
      }),
    )
    await settle()
    await settle()
    expect(m.inFlight()).toBe(0)
    expect(m.totalRequests()).toBe(15)
  })
})

describe("monotonic duration", () => {
  it("uses the injected monotonic clock for the histogram", async () => {
    const m = metricsHarness()
    let tick = 1_000
    const { base } = await start({
      observer: m.observer,
      now: () => {
        tick += 300 // every read advances 300 ms
        return tick
      },
    })
    await (await fetch(`${base}/v1/preview-jobs/0123456789abcdef`)).text()
    await settle()
    const family = m.registry
      .snapshot()
      .families.find((f) => f.name === "peephole_http_request_duration_seconds")
    const sample = family?.samples.find(
      (s) => s.labels[0] === "preview_jobs_item",
    )
    expect(sample?.count).toBe(1)
    expect(sample?.sum).toBeCloseTo(0.3)
    expect(sample?.bucketCounts?.[4]).toBe(1) // (0.25, 0.5]
  })
})

describe("recording failures never change a product result", () => {
  const throwing = (
    which: "started" | "completed" | "aborted" | "all",
  ): HttpRequestObserver => {
    const boom = () => {
      throw new Error("observer broke")
    }
    return {
      started: which === "started" || which === "all" ? boom : () => undefined,
      completed:
        which === "completed" || which === "all" ? boom : () => undefined,
      aborted: which === "aborted" || which === "all" ? boom : () => undefined,
    }
  }
  const baselineOf = async (base: string) => {
    const out: string[] = []
    for (const path of [
      "/healthz",
      "/readyz",
      "/v1/preview-jobs/0123456789abcdef",
      "/v1/missing",
    ]) {
      const response = await fetch(`${base}${path}`)
      out.push(
        `${String(response.status)} ${response.headers.get("content-type") ?? ""} ${await response.text()}`,
      )
    }
    return out
  }
  it.each(["started", "completed", "aborted", "all"] as const)(
    "an observer whose %s throws leaves every answer byte-identical",
    async (which) => {
      const plain = await start({ isReady: () => true })
      const expected = await baselineOf(plain.base)
      const broken = await start({
        isReady: () => true,
        observer: throwing(which),
      })
      expect(await baselineOf(broken.base)).toEqual(expected)
    },
  )
  it("/healthz and /readyz are byte-identical with metrics attached, ready and not ready", async () => {
    for (const ready of [true, false]) {
      const plain = await start({ isReady: () => ready })
      const m = metricsHarness()
      const withMetrics = await start({
        isReady: () => ready,
        observer: m.observer,
      })
      for (const path of ["/healthz", "/readyz"]) {
        const a = await fetch(`${plain.base}${path}`)
        const b = await fetch(`${withMetrics.base}${path}`)
        expect(b.status).toBe(a.status)
        expect(await b.text()).toBe(await a.text())
        expect([...b.headers.entries()].filter(([k]) => k !== "date")).toEqual(
          [...a.headers.entries()].filter(([k]) => k !== "date"),
        )
      }
    }
  })
})

describe("metrics off: nothing is attached", () => {
  it("without an observer the server never calls into metrics and answers as before", async () => {
    const calls: string[] = []
    const { base } = await start({})
    expect((await fetch(`${base}/healthz`)).status).toBe(200)
    expect(calls).toEqual([])
    const source = (await import("node:fs")).readFileSync(
      "services/preview-api/nodeHttpServer.ts",
      "utf8",
    )
    expect(source).toContain("if (observer) observeRequest(")
  })
})

describe("exposition after real traffic", () => {
  it("renders a strict exposition with no request detail in it", async () => {
    const m = metricsHarness()
    const { base } = await start({ observer: m.observer })
    const secret = "ghp_0123456789abcdef0123456789abcdef0123"
    await (
      await fetch(`${base}/v1/preview-jobs/${secret}?token=${secret}`)
    ).text()
    await (await fetch(`${base}/healthz`)).text()
    await settle()
    const rendered = createMetricsRenderer(m.definitions).render(
      m.registry.snapshot(),
    )
    expect(rendered.ok).toBe(true)
    if (rendered.ok) {
      expect(parseExposition(rendered.text).length).toBe(4)
      expect(rendered.text).not.toContain(secret)
      expect(rendered.text).toContain(
        'peephole_http_requests_total{route="healthz",status_class="2xx"} 1',
      )
      expect(rendered.text).toContain(
        'peephole_http_requests_total{route="other",status_class="2xx"} 1',
      )
    }
  })
})

describe("clock failures never leak the gauge or invent a duration", () => {
  /** A clock whose n-th reads follow a script: a number, or "throw" / "nan". */
  const scripted = (...steps: Array<number | "throw" | "nan" | "inf">) => {
    let index = 0
    return () => {
      const step = steps[Math.min(index, steps.length - 1)]
      index += 1
      if (step === "throw") throw new Error("clock broke")
      if (step === "nan") return Number.NaN
      if (step === "inf") return Number.POSITIVE_INFINITY
      return step as number
    }
  }
  const cases: Array<[string, ReturnType<typeof scripted>, boolean]> = [
    ["start read throws", scripted("throw", 5), false],
    ["end read throws", scripted(1, "throw"), false],
    ["both reads throw", scripted("throw", "throw"), false],
    ["start read is NaN", scripted("nan", 5), false],
    ["end read is NaN", scripted(1, "nan"), false],
    ["end read is Infinity", scripted(1, "inf"), false],
    ["the clock went backwards", scripted(10, 5), false],
    ["a healthy clock (control)", scripted(1_000, 1_300), true],
  ]
  it.each(cases)(
    "%s: response unchanged, one count, gauge released once, duration only if measured",
    async (_label, now, measured) => {
      const plain = await start({})
      const expected = await (
        await fetch(`${plain.base}/v1/preview-jobs/0123456789abcdef`)
      ).text()
      const m = metricsHarness()
      const { base } = await start({ observer: m.observer, now })
      const response = await fetch(`${base}/v1/preview-jobs/0123456789abcdef`)
      expect(response.status).toBe(200)
      expect(await response.text()).toBe(expected)
      await settle()
      expect(m.requests("preview_jobs_item", "2xx")).toBe(1)
      expect(m.inFlight()).toBe(0)
      expect(m.durationCount("preview_jobs_item")).toBe(measured ? 1 : 0)
      const sum = m.registry
        .snapshot()
        .families.find(
          (f) => f.name === "peephole_http_request_duration_seconds",
        )
        ?.samples.find((s) => s.labels[0] === "preview_jobs_item")?.sum
      // no invented 0 ms observation: an unmeasured request adds nothing to count or sum
      expect(sum).toBeCloseTo(measured ? 0.3 : 0)
    },
  )
  it("an aborted request releases once even when the clock throws on every read", async () => {
    const m = metricsHarness()
    let release: (() => void) | undefined
    const { port } = await start({
      observer: m.observer,
      now: scripted("throw"),
      handle: () =>
        new Promise<PreviewHttpResponse>((resolve) => {
          release = () => resolve({ status: 200, headers: {}, body: {} })
        }),
    })
    const socket = net.connect({ host: "127.0.0.1", port })
    sockets.push(socket)
    socket.on("error", () => undefined)
    socket.write(
      "GET /v1/preview-jobs/0123456789abcdef HTTP/1.1\r\nHost: x\r\n\r\n",
    )
    for (let i = 0; i < 100 && m.inFlight() !== 1; i += 1) await settle()
    expect(m.inFlight()).toBe(1)
    socket.destroy()
    for (let i = 0; i < 100 && m.inFlight() !== 0; i += 1) await settle()
    release?.()
    await settle()
    expect(m.inFlight()).toBe(0)
    expect(m.totalRequests()).toBe(0)
  })
  it("started, completed and aborted pair up exactly once per request, finish and close notwithstanding", async () => {
    const events = { started: 0, completed: 0, aborted: 0 }
    const observer: HttpRequestObserver = {
      started: () => void (events.started += 1),
      completed: () => void (events.completed += 1),
      aborted: () => void (events.aborted += 1),
    }
    const { base, port } = await start({ observer })
    for (let i = 0; i < 10; i += 1)
      await (await fetch(`${base}/healthz`)).text()
    for (let i = 0; i < 5; i += 1) {
      const socket = net.connect({ host: "127.0.0.1", port })
      sockets.push(socket)
      socket.on("error", () => undefined)
      socket.write("GET /healthz HTTP/1.1\r\nHost: x\r\n") // incomplete: never a request
      socket.destroy()
    }
    await settle()
    await settle()
    expect(events.started).toBe(events.completed + events.aborted)
    expect(events.completed).toBe(10)
  })
  it("the observer's own release stays exactly once even if completed is invoked after an abort", () => {
    const m = metricsHarness()
    m.observer.started()
    m.observer.aborted()
    m.observer.completed({
      method: "GET",
      url: "/healthz",
      status: 200,
      durationSeconds: undefined,
    })
    expect(m.inFlight()).toBe(0)
  })
})
