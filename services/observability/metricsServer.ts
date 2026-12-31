import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http"
import type { AddressInfo } from "node:net"

import { METRICS_BIND_HOST } from "./metricsConfig"
import { MAX_OUTPUT_BYTES } from "./metricsRegistry"
import type { RenderResult } from "./prometheusFormat"

/**
 * The metrics listener (M2, docs/METRICS_DESIGN.md sections 4 and 9).
 *
 * - Bound to `127.0.0.1` only; the host is not a parameter.
 * - `GET /metrics` and nothing else. The `Host` header must be the loopback
 *   name and the bound port (a browser reaching the port through DNS
 *   rebinding sends another name and gets 421). No query, no body.
 * - One scrape at a time: a second one gets 503 immediately. A slow or
 *   stalled reader is cut off after `responseTimeoutMs`, which frees the slot.
 * - Few connections, short header/request timeouts, small headers, no
 *   keep-alive.
 * - The body comes from an injected, synchronous `render()` that reads memory
 *   only. A failed render, a throwing render or a body above the byte limit is
 *   answered 500 with a fixed text: an incomplete exposition is never sent as
 *   a 200.
 * - Every callback is isolated: a throwing `onScrape`/`onError` changes
 *   nothing. Runtime socket and server errors are handled, never uncaught.
 */

export type ScrapeOutcome = "ok" | "busy" | "render_failed"

export interface MetricsServerLimits {
  maxConnections: number
  headersTimeoutMs: number
  requestTimeoutMs: number
  responseTimeoutMs: number
  closeTimeoutMs: number
  /** Upper bound for start(): a listener that is not up by then is abandoned. */
  startTimeoutMs: number
  /** How often Node checks header/request timeouts (its default is 30 s). */
  checkIntervalMs: number
  maxHeaderBytes: number
  maxBodyBytes: number
}

export const DEFAULT_METRICS_LIMITS: Readonly<MetricsServerLimits> =
  Object.freeze({
    maxConnections: 16,
    headersTimeoutMs: 5_000,
    requestTimeoutMs: 5_000,
    responseTimeoutMs: 5_000,
    closeTimeoutMs: 2_000,
    startTimeoutMs: 3_000,
    checkIntervalMs: 1_000,
    maxHeaderBytes: 4_096,
    maxBodyBytes: MAX_OUTPUT_BYTES,
  })

export interface MetricsServerOptions {
  /** 0 asks the operating system for a free port (tests); the product config never yields 0. */
  readonly port: number
  readonly render: () => RenderResult
  readonly onScrape?: (outcome: ScrapeOutcome) => void
  /** Receives an allowlisted error code only (`[A-Z0-9_]{1,32}`), never a message. */
  readonly onError?: (code: string) => void
  readonly limits?: Partial<MetricsServerLimits>
  readonly createServer?: typeof createHttpServer
}

export interface MetricsServer {
  start(): Promise<{ readonly port: number }>
  /** Idempotent, never throws, bounded by `closeTimeoutMs`. */
  stop(): Promise<void>
  readonly listening: boolean
}

/** Failure of `start()`: only a fixed message and an allowlisted code. */
export class MetricsListenError extends Error {
  constructor(readonly code: string) {
    super("METRICS_LISTEN_FAILED")
    this.name = "MetricsListenError"
  }
}

export function safeErrorCode(error: unknown): string {
  try {
    const code =
      error !== null && typeof error === "object"
        ? (error as { code?: unknown }).code
        : undefined
    return typeof code === "string" && /^[A-Z0-9_]{1,32}$/.test(code)
      ? code
      : "UNKNOWN"
  } catch {
    return "UNKNOWN"
  }
}

const EXPOSITION_TYPE = "text/plain; version=0.0.4; charset=utf-8"

export function createMetricsServer(
  options: MetricsServerOptions,
): MetricsServer {
  const limits: MetricsServerLimits = {
    ...DEFAULT_METRICS_LIMITS,
    ...options.limits,
  }
  const create = options.createServer ?? createHttpServer
  let boundPort = 0
  let busy = false
  let startedOnce = false
  let stopped = false
  let abandoned = false
  let pendingStartReject: ((code: string) => void) | undefined

  const guarded = (action: () => void): void => {
    try {
      action()
    } catch {
      // instrumentation callbacks never affect the listener
    }
  }

  const send = (
    response: ServerResponse,
    status: number,
    body: string,
    headers: Record<string, string> = {},
  ): void => {
    if (response.headersSent || response.destroyed) {
      response.destroy()
      return
    }
    response.writeHead(status, {
      "content-type":
        status === 200 ? EXPOSITION_TYPE : "text/plain; charset=utf-8",
      "content-length": String(Buffer.byteLength(body)),
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      connection: "close",
      ...headers,
    })
    response.end(body)
  }

  const allowedHost = (host: string | undefined): boolean =>
    host === `127.0.0.1:${String(boundPort)}` ||
    (host !== undefined &&
      host.toLowerCase() === `localhost:${String(boundPort)}`)

  const hasBody = (request: IncomingMessage): boolean => {
    const length = request.headers["content-length"]
    return (
      request.headers["transfer-encoding"] !== undefined ||
      (length !== undefined && length !== "0")
    )
  }

  const handle = (request: IncomingMessage, response: ServerResponse): void => {
    try {
      if (!allowedHost(request.headers.host)) {
        send(response, 421, "misdirected request\n")
        return
      }
      if (request.method !== "GET") {
        send(response, 405, "method not allowed\n", { allow: "GET" })
        return
      }
      // exact match: no query string, no trailing slash, no case folding
      if (request.url !== "/metrics") {
        send(response, 404, "not found\n")
        return
      }
      if (hasBody(request)) {
        send(response, 400, "bad request\n")
        return
      }
      if (busy) {
        guarded(() => options.onScrape?.("busy"))
        send(response, 503, "busy\n", { "retry-after": "1" })
        return
      }

      busy = true
      let released = false
      const release = (): void => {
        if (released) return
        released = true
        busy = false
      }
      response.once("close", release)
      // a stalled reader is cut off, which also frees the scrape slot
      response.setTimeout(limits.responseTimeoutMs, () => response.destroy())

      let result: RenderResult
      try {
        result = options.render()
      } catch {
        result = { ok: false, reason: "INTERNAL" }
      }
      if (!result.ok || result.text.length > limits.maxBodyBytes) {
        guarded(() => options.onScrape?.("render_failed"))
        send(response, 500, "metrics unavailable\n")
        return
      }
      guarded(() => options.onScrape?.("ok"))
      send(response, 200, result.text)
    } catch {
      try {
        send(response, 500, "metrics unavailable\n")
      } catch {
        response.destroy()
      }
    }
  }

  const server: Server = create(
    {
      maxHeaderSize: limits.maxHeaderBytes,
      keepAlive: false,
      connectionsCheckingInterval: limits.checkIntervalMs,
    },
    (request, response) => handle(request, response),
  )
  server.maxConnections = limits.maxConnections
  server.headersTimeout = limits.headersTimeoutMs
  server.requestTimeout = limits.requestTimeoutMs
  server.timeout = limits.requestTimeoutMs
  server.keepAliveTimeout = 1
  server.on("clientError", (_error, socket) => {
    try {
      if (socket.writable) {
        socket.end(
          "HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
        )
      } else {
        socket.destroy()
      }
    } catch {
      socket.destroy()
    }
  })
  // a socket error after the response started is not the product's business
  server.on("connection", (socket) => {
    socket.on("error", () => undefined)
  })

  return {
    get listening() {
      return server.listening
    },
    start() {
      if (startedOnce || stopped)
        return Promise.reject(new MetricsListenError("ALREADY_STARTED"))
      startedOnce = true
      return new Promise((resolve, reject) => {
        let settled = false
        const settle = (action: () => void): void => {
          if (settled) return
          settled = true
          clearTimeout(startTimer)
          pendingStartReject = undefined
          action()
        }
        const failed = (error: unknown): void => {
          settle(() => reject(new MetricsListenError(safeErrorCode(error))))
        }
        // a start that is abandoned (timeout) or overtaken by stop() must not
        // leave a listener behind if the listen callback arrives later
        const closeIfLate = (): void => {
          try {
            if (server.listening) {
              server.close()
              server.closeAllConnections()
            }
          } catch {
            // nothing else to do
          }
        }
        pendingStartReject = (code) => {
          settle(() => reject(new MetricsListenError(code)))
          closeIfLate()
        }
        const startTimer = setTimeout(() => {
          abandoned = true
          settle(() => reject(new MetricsListenError("START_TIMEOUT")))
          closeIfLate()
        }, limits.startTimeoutMs)
        startTimer.unref()
        server.once("error", failed)
        try {
          server.listen({ host: METRICS_BIND_HOST, port: options.port }, () => {
            server.off("error", failed)
            if (stopped || abandoned) {
              closeIfLate()
              settle(() =>
                reject(
                  new MetricsListenError(stopped ? "STOPPED" : "START_TIMEOUT"),
                ),
              )
              return
            }
            server.on("error", (error) => {
              guarded(() => options.onError?.(safeErrorCode(error)))
            })
            const address = server.address() as AddressInfo | null
            boundPort = address?.port ?? options.port
            // never the reason the process stays alive
            server.unref()
            settle(() => resolve({ port: boundPort }))
          })
        } catch (error) {
          server.off("error", failed)
          failed(error)
        }
      })
    },
    stop() {
      stopped = true
      // a start that is still pending ends now; a late listen callback closes itself
      pendingStartReject?.("STOPPED")
      return new Promise<void>((resolve) => {
        let done = false
        let timer: ReturnType<typeof setTimeout> | undefined
        const finish = (): void => {
          if (done) return
          done = true
          if (timer !== undefined) clearTimeout(timer)
          resolve()
        }
        try {
          if (!server.listening) {
            finish()
            return
          }
          timer = setTimeout(finish, limits.closeTimeoutMs)
          server.close(() => finish())
          // scrapes are short: do not wait for a client that holds a socket
          server.closeAllConnections()
        } catch {
          finish()
        }
      })
    },
  }
}
