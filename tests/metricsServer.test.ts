import net from "node:net"
import os from "node:os"
import type { Server } from "node:http"
import { createServer as createHttpServer } from "node:http"
import { afterEach, describe, expect, it } from "vitest"

import {
  MetricsListenError,
  createMetricsServer,
  type MetricsServer,
  type MetricsServerOptions,
  type ScrapeOutcome,
} from "../services/observability/metricsServer"
import type { RenderResult } from "../services/observability/prometheusFormat"
import { parseExposition } from "./support/prometheusTextParser"

const BODY = [
  "# HELP peephole_t_total Test.",
  "# TYPE peephole_t_total counter",
  "peephole_t_total 7",
  "",
].join("\n")
const ok = (text = BODY): RenderResult => ({
  ok: true,
  text,
  bytes: text.length,
  series: 1,
})

const started: MetricsServer[] = []
const raw: net.Socket[] = []
afterEach(async () => {
  for (const socket of raw.splice(0)) socket.destroy()
  await Promise.all(started.splice(0).map((server) => server.stop()))
})

async function boot(options: Partial<MetricsServerOptions> = {}) {
  const outcomes: ScrapeOutcome[] = []
  const errors: string[] = []
  const server = createMetricsServer({
    port: 0,
    render: () => ok(),
    onScrape: (outcome) => outcomes.push(outcome),
    onError: (code) => errors.push(code),
    ...options,
  })
  started.push(server)
  const { port } = await server.start()
  return { server, port, outcomes, errors }
}

interface RawResponse {
  status: number | null
  headers: Record<string, string>
  body: string
  closed: boolean
}

/** One raw HTTP exchange: exact control over the request line and every header. */
function exchange(
  port: number,
  request: string,
  timeoutMs = 3000,
): Promise<RawResponse> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port })
    raw.push(socket)
    let data = ""
    let closed = false
    const finish = () => {
      const split = data.indexOf("\r\n\r\n")
      const head = split === -1 ? data : data.slice(0, split)
      const lines = head.split("\r\n")
      const status = /^HTTP\/1\.[01] (\d{3})/.exec(lines[0] ?? "")
      const headers: Record<string, string> = {}
      for (const line of lines.slice(1)) {
        const at = line.indexOf(":")
        if (at > 0)
          headers[line.slice(0, at).toLowerCase()] = line.slice(at + 1).trim()
      }
      resolve({
        status: status ? Number(status[1]) : null,
        headers,
        body: split === -1 ? "" : data.slice(split + 4),
        closed,
      })
    }
    const timer = setTimeout(() => {
      socket.destroy()
      finish()
    }, timeoutMs)
    socket.on("data", (chunk) => {
      data += chunk.toString("latin1")
    })
    socket.on("error", () => undefined)
    socket.on("close", () => {
      closed = true
      clearTimeout(timer)
      finish()
    })
    socket.write(request)
  })
}

const get = (
  port: number,
  path = "/metrics",
  host = `127.0.0.1:${String(port)}`,
) =>
  exchange(
    port,
    `GET ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`,
  )

describe("the listener", () => {
  it("serves the exposition on GET /metrics with the fixed headers", async () => {
    const { port, outcomes } = await boot()
    const response = await get(port)
    expect(response.status).toBe(200)
    expect(response.body).toBe(BODY)
    expect(response.headers["content-type"]).toBe(
      "text/plain; version=0.0.4; charset=utf-8",
    )
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(response.headers["x-content-type-options"]).toBe("nosniff")
    expect(response.headers.connection).toBe("close")
    expect(Number(response.headers["content-length"])).toBe(BODY.length)
    expect(response.headers["access-control-allow-origin"]).toBeUndefined()
    expect(response.headers["set-cookie"]).toBeUndefined()
    expect(parseExposition(response.body)).toHaveLength(1)
    expect(outcomes).toEqual(["ok"])
  })
  it("is bound to 127.0.0.1 and to nothing else", async () => {
    let created: Server | undefined
    const { port } = await boot({
      createServer: ((...args: Parameters<typeof createHttpServer>) => {
        created = createHttpServer(...args)
        return created
      }) as typeof createHttpServer,
    })
    const address = created?.address()
    expect(address).toMatchObject({
      address: "127.0.0.1",
      family: "IPv4",
      port,
    })
    // every other address of this machine refuses the connection
    const others = Object.values(os.networkInterfaces())
      .flat()
      .filter(
        (entry) =>
          entry && entry.family === "IPv4" && entry.address !== "127.0.0.1",
      )
      .map((entry) => (entry as { address: string }).address)
    for (const host of others) {
      const result = await new Promise<string>((resolve) => {
        const socket = net.connect({ host, port })
        raw.push(socket)
        const timer = setTimeout(() => {
          socket.destroy()
          resolve("timeout")
        }, 2000)
        socket.once("connect", () => {
          clearTimeout(timer)
          socket.destroy()
          resolve("connected")
        })
        socket.once("error", (error: NodeJS.ErrnoException) => {
          clearTimeout(timer)
          resolve(error.code ?? "error")
        })
      })
      expect(result).not.toBe("connected")
    }
  })

  it.each(["POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS", "TRACE"])(
    "answers %s with 405 and Allow: GET",
    async (method) => {
      const { port, outcomes } = await boot()
      const response = await exchange(
        port,
        `${method} /metrics HTTP/1.1\r\nHost: 127.0.0.1:${String(port)}\r\nConnection: close\r\n\r\n`,
      )
      expect(response.status).toBe(405)
      expect(response.headers.allow).toBe("GET")
      expect(response.body).not.toContain("peephole_")
      expect(outcomes).toEqual([])
    },
  )
  it("gives CONNECT no exposition (Node closes the connection without a response)", async () => {
    const { port, outcomes } = await boot()
    const response = await exchange(
      port,
      `CONNECT 127.0.0.1:${String(port)} HTTP/1.1
Host: 127.0.0.1:${String(port)}

`,
    )
    expect(response.status).not.toBe(200)
    expect(response.body).not.toContain("peephole_t_total")
    expect(outcomes).toEqual([])
  })
  it.each([
    "/",
    "/metrics/",
    "/metrics?x=1",
    "/metrics?",
    "/METRICS",
    "/Metrics",
    "/metric",
    "//metrics",
    "/metrics%2F",
    "/metrics%00",
    "/%6detrics",
    "/healthz",
    "/readyz",
    "/v1/preview-jobs",
    "/../metrics",
    "/metrics/..",
    "/favicon.ico",
    "*",
  ])("answers GET %s with 404 and no exposition", async (path) => {
    const { port, outcomes } = await boot()
    const response = await get(port, path)
    expect([404, 400]).toContain(response.status)
    expect(response.body).not.toContain("peephole_t_total")
    expect(outcomes).toEqual([])
  })
  it("answers 421 for a Host that is not the loopback name and the bound port, whatever the method and path", async () => {
    const { port, outcomes } = await boot()
    const bad = [
      "evil.example",
      "evil.example:" + String(port),
      "127.0.0.1",
      "127.0.0.1:1",
      `127.0.0.1:${String(port)}.evil.example`,
      `127.0.0.1:${String(port)}:1`,
      `[::1]:${String(port)}`,
      `0.0.0.0:${String(port)}`,
      `10.0.0.5:${String(port)}`,
      `localhost`,
      `localhost:1`,
      `127.0.0.1.evil.example:${String(port)}`,
    ]
    for (const host of bad) {
      for (const [method, path] of [
        ["GET", "/metrics"],
        ["POST", "/metrics"],
        ["GET", "/other"],
      ] as const) {
        const response = await exchange(
          port,
          `${method} ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`,
        )
        expect(response.status, `${host} ${method} ${path}`).toBe(421)
        expect(response.body).not.toContain("peephole_t_total")
      }
    }
    expect(outcomes).toEqual([])
    for (const host of [
      `127.0.0.1:${String(port)}`,
      `localhost:${String(port)}`,
      `LOCALHOST:${String(port)}`,
    ])
      expect((await get(port, "/metrics", host)).status).toBe(200)
  })
  it("never answers 200 without a Host header", async () => {
    const { port } = await boot()
    const response = await exchange(
      port,
      "GET /metrics HTTP/1.1\r\nConnection: close\r\n\r\n",
    )
    expect(response.status).not.toBe(200)
    expect(response.body).not.toContain("peephole_t_total")
  })
  it("refuses a request that carries a body", async () => {
    const { port, outcomes } = await boot()
    const host = `127.0.0.1:${String(port)}`
    const withLength = await exchange(
      port,
      `GET /metrics HTTP/1.1\r\nHost: ${host}\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello`,
    )
    const chunked = await exchange(
      port,
      `GET /metrics HTTP/1.1\r\nHost: ${host}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n0\r\n\r\n`,
    )
    expect(withLength.status).toBe(400)
    expect(chunked.status).toBe(400)
    expect(outcomes).toEqual([])
  })
  it("refuses an oversized header block without crashing", async () => {
    const { port, errors } = await boot()
    const response = await exchange(
      port,
      `GET /metrics HTTP/1.1\r\nHost: 127.0.0.1:${String(port)}\r\nX-Pad: ${"a".repeat(20_000)}\r\nConnection: close\r\n\r\n`,
    )
    expect(response.status).not.toBe(200)
    expect((await get(port)).status).toBe(200)
    expect(errors).toEqual([])
  })
})

describe("render failures never produce a 200", () => {
  it("answers 500 with a fixed body for a failed render, then recovers", async () => {
    let failing = true
    const { port, outcomes } = await boot({
      render: () =>
        failing ? { ok: false, reason: "OUTPUT_TOO_LARGE" } : ok(),
    })
    const bad = await get(port)
    expect(bad.status).toBe(500)
    expect(bad.body).toBe("metrics unavailable\n")
    expect(bad.headers["content-type"]).toBe("text/plain; charset=utf-8")
    failing = false
    const good = await get(port)
    expect(good.status).toBe(200)
    expect(good.body).toBe(BODY)
    expect(outcomes).toEqual(["render_failed", "ok"])
  })
  it("answers 500 when render throws, without leaking the message", async () => {
    const { port, outcomes } = await boot({
      render: () => {
        throw new Error(
          "secret /var/lib/peephole/x ghp_0123456789abcdef0123456789abcdef0123",
        )
      },
    })
    const response = await get(port)
    expect(response.status).toBe(500)
    expect(response.body).toBe("metrics unavailable\n")
    expect(response.body).not.toContain("secret")
    expect(outcomes).toEqual(["render_failed"])
  })
  it("answers 500, not a truncated 200, for a body above the byte limit", async () => {
    const { port } = await boot({
      render: () => ok("x".repeat(2000)),
      limits: { maxBodyBytes: 1000 },
    })
    const response = await get(port)
    expect(response.status).toBe(500)
    expect(response.body).toBe("metrics unavailable\n")
  })
  it("is not affected by callbacks that throw", async () => {
    const { port } = await boot({
      onScrape: () => {
        throw new Error("boom")
      },
      onError: () => {
        throw new Error("boom")
      },
    })
    expect((await get(port)).status).toBe(200)
    expect((await get(port)).status).toBe(200)
  })
})

describe("one scrape at a time, slow clients and connection limits", () => {
  /**
   * A server whose first `count` responses are held back by `hold`: it makes a slow
   * response deterministic without depending on operating-system buffers.
   */
  const slowFirst = (
    count: number,
    hold: (end: () => void) => void,
  ): typeof createHttpServer => {
    let remaining = count
    return ((
      options: Parameters<typeof createHttpServer>[0],
      listener: Parameters<typeof createHttpServer>[1],
    ) =>
      createHttpServer(options as never, (request, response) => {
        if (request.url === "/metrics" && remaining > 0) {
          remaining -= 1
          const end = response.end.bind(response)
          response.end = ((...args: unknown[]) => {
            hold(() => (end as (...a: unknown[]) => void)(...args))
            return response
          }) as typeof response.end
        }
        ;(listener as (q: typeof request, r: typeof response) => void)(
          request,
          response,
        )
      })) as typeof createHttpServer
  }

  it("answers 503 to a second scrape while the first is still being answered, then serves again", async () => {
    let release: (() => void) | undefined
    const { port, outcomes } = await boot({
      createServer: slowFirst(1, (end) => {
        release = end
      }),
    })
    const first = get(port)
    await new Promise((resolve) => setTimeout(resolve, 150))
    const second = await get(port)
    expect(second.status).toBe(503)
    expect(second.headers["retry-after"]).toBe("1")
    expect(second.body).toBe("busy\n")
    release?.()
    expect((await first).status).toBe(200)
    expect((await get(port)).status).toBe(200)
    expect(outcomes).toEqual(["ok", "busy", "ok"])
  })
  it("cuts off a response that never completes after the response timeout, which frees the slot", async () => {
    const { port, outcomes } = await boot({
      createServer: slowFirst(1, () => undefined),
      limits: {
        responseTimeoutMs: 300,
        requestTimeoutMs: 300,
        checkIntervalMs: 50,
      },
    })
    const stuck = get(port)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect((await get(port)).status).toBe(503)
    const stuckResponse = await stuck
    expect(stuckResponse.status).toBeNull()
    expect(stuckResponse.closed).toBe(true)
    const after = await get(port)
    expect(after.status).toBe(200)
    expect(outcomes).toEqual(["ok", "busy", "ok"])
  }, 10_000)
  it("frees the slot when the client resets in the middle of a response", async () => {
    const big = "y".repeat(8 * 1024 * 1024)
    let serveBig = true
    const { port, outcomes, errors } = await boot({
      render: () => ok(serveBig ? big : BODY),
      limits: { maxBodyBytes: 100 * 1024 * 1024 },
    })
    await new Promise<void>((resolve) => {
      const socket = net.connect({ host: "127.0.0.1", port })
      raw.push(socket)
      socket.on("error", () => undefined)
      socket.once("data", () => {
        socket.destroy()
        resolve()
      })
      socket.write(
        `GET /metrics HTTP/1.1\r\nHost: 127.0.0.1:${String(port)}\r\nConnection: close\r\n\r\n`,
      )
    })
    serveBig = false
    await new Promise((resolve) => setTimeout(resolve, 200))
    const next = await get(port)
    expect(next.status).toBe(200)
    expect(outcomes.slice(0, 2)).toEqual(["ok", "ok"])
    expect(errors).toEqual([])
  })
  it("cuts off a client that never finishes its request headers, and keeps serving", async () => {
    const { port } = await boot({
      limits: {
        headersTimeoutMs: 300,
        requestTimeoutMs: 300,
        checkIntervalMs: 50,
      },
    })
    const stalled = net.connect({ host: "127.0.0.1", port })
    raw.push(stalled)
    stalled.on("error", () => undefined)
    // the server may answer 400 before it closes: read it, or "close" never comes
    stalled.resume()
    stalled.write(
      `GET /metrics HTTP/1.1\r\nHost: 127.0.0.1:${String(port)}\r\n`,
    )
    const closed = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 3000)
      stalled.on("close", () => {
        clearTimeout(timer)
        resolve(true)
      })
    })
    expect(closed).toBe(true)
    expect((await get(port)).status).toBe(200)
  })
  it("drops connections above the limit and recovers when they close", async () => {
    const { port } = await boot({
      limits: { maxConnections: 3, requestTimeoutMs: 5000 },
    })
    const sockets = Array.from({ length: 10 }, () => {
      const socket = net.connect({ host: "127.0.0.1", port })
      raw.push(socket)
      socket.on("error", () => undefined)
      socket.resume()
      return socket
    })
    await new Promise((resolve) => setTimeout(resolve, 400))
    const stillOpen = sockets.filter((socket) => !socket.destroyed).length
    expect(stillOpen).toBeLessThanOrEqual(3)
    for (const socket of sockets) socket.destroy()
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect((await get(port)).status).toBe(200)
  })
})

describe("start, stop and errors", () => {
  it("reports a port in use as an allowlisted code and keeps nothing running", async () => {
    const blocker = net.createServer()
    await new Promise<void>((resolve) =>
      blocker.listen(0, "127.0.0.1", resolve),
    )
    const busyPort = (blocker.address() as net.AddressInfo).port
    try {
      const server = createMetricsServer({ port: busyPort, render: () => ok() })
      started.push(server)
      const failure = await server.start().then(
        () => undefined,
        (error: unknown) => error,
      )
      expect(failure).toBeInstanceOf(MetricsListenError)
      expect((failure as MetricsListenError).code).toBe("EADDRINUSE")
      expect((failure as Error).message).toBe("METRICS_LISTEN_FAILED")
      expect(server.listening).toBe(false)
      await expect(server.stop()).resolves.toBeUndefined()
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()))
    }
  })
  it("closes the listener on stop, idempotently, and frees the port", async () => {
    const { server, port } = await boot()
    expect(server.listening).toBe(true)
    await server.stop()
    await server.stop()
    expect(server.listening).toBe(false)
    const refused = await new Promise<string>((resolve) => {
      const socket = net.connect({ host: "127.0.0.1", port })
      raw.push(socket)
      socket.once("connect", () => resolve("connected"))
      socket.once("error", (error: NodeJS.ErrnoException) =>
        resolve(error.code ?? "error"),
      )
    })
    expect(refused).toBe("ECONNREFUSED")
    // the port can be taken again at once
    const again = net.createServer()
    await new Promise<void>((resolve, reject) => {
      again.once("error", reject)
      again.listen(port, "127.0.0.1", resolve)
    })
    await new Promise<void>((resolve) => again.close(() => resolve()))
    await expect(server.start()).rejects.toBeInstanceOf(MetricsListenError)
  })
  it("stop is bounded even when a client holds a connection open, and works before start", async () => {
    const never = createMetricsServer({ port: 0, render: () => ok() })
    await expect(never.stop()).resolves.toBeUndefined()
    const { server, port } = await boot({ limits: { closeTimeoutMs: 500 } })
    const idle = net.connect({ host: "127.0.0.1", port })
    raw.push(idle)
    idle.on("error", () => undefined)
    await new Promise((resolve) => idle.once("connect", resolve))
    const startedAt = Date.now()
    await server.stop()
    expect(Date.now() - startedAt).toBeLessThan(1500)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(idle.destroyed).toBe(true)
  })
  it("reports a runtime server error once through onError with an allowlisted code, and does not throw", async () => {
    let created: Server | undefined
    const { errors } = await boot({
      createServer: ((...args: Parameters<typeof createHttpServer>) => {
        created = createHttpServer(...args)
        return created
      }) as typeof createHttpServer,
    })
    expect(() => {
      created?.emit(
        "error",
        Object.assign(new Error("secret message /var/lib/x"), {
          code: "EMFILE",
        }),
      )
      created?.emit(
        "error",
        Object.assign(new Error("another"), { code: "weird code!" }),
      )
    }).not.toThrow()
    expect(errors).toEqual(["EMFILE", "UNKNOWN"])
  })
})

describe("start is bounded and races with stop leave no listener", () => {
  /** A real server whose listen() is held back until the test releases it. */
  function delayedFactory() {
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
  const portFree = (port: number) =>
    new Promise<boolean>((resolve) => {
      const probe = net.createServer()
      probe.once("error", () => resolve(false))
      probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)))
    })
  const freePort = async () => {
    const probe = net.createServer()
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve))
    const port = (probe.address() as net.AddressInfo).port
    await new Promise<void>((resolve) => probe.close(() => resolve()))
    return port
  }

  it("rejects with START_TIMEOUT when the listener is not up in time, and a late listen closes itself", async () => {
    const { factory, held } = delayedFactory()
    const port = await freePort()
    const server = createMetricsServer({
      port,
      render: () => ok(),
      createServer: factory,
      limits: { startTimeoutMs: 80 },
    })
    started.push(server)
    const begun = Date.now()
    await expect(server.start()).rejects.toMatchObject({
      code: "START_TIMEOUT",
    })
    expect(Date.now() - begun).toBeLessThan(1500)
    held.release?.()
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(server.listening).toBe(false)
    expect(await portFree(port)).toBe(true)
  })
  it("stop() during a pending start ends the start and no listener appears afterwards", async () => {
    const { factory, held } = delayedFactory()
    const port = await freePort()
    const server = createMetricsServer({
      port,
      render: () => ok(),
      createServer: factory,
    })
    started.push(server)
    const pending = server.start()
    const outcome = pending.then(
      () => "resolved",
      (error: MetricsListenError) => error.code,
    )
    await server.stop()
    expect(await outcome).toBe("STOPPED")
    held.release?.()
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(server.listening).toBe(false)
    expect(await portFree(port)).toBe(true)
    await expect(server.start()).rejects.toMatchObject({
      code: "ALREADY_STARTED",
    })
  })
  it("a normal start is not affected by the start timer and leaves no timer behind", async () => {
    const { server, port } = await boot({ limits: { startTimeoutMs: 60_000 } })
    expect(
      (await fetch(`http://127.0.0.1:${String(port)}/metrics`)).status,
    ).toBe(200)
    await server.stop()
    expect(server.listening).toBe(false)
  })
})
