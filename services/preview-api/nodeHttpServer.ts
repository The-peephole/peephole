import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http"
import type { AddressInfo } from "node:net"
import { performance } from "node:perf_hooks"

import type { PreviewApiErrorCode, PreviewRequester } from "../../types/preview"
import type { PreviewHttpRequest, PreviewHttpResponse } from "./http"
import { GitHubAppOAuthError } from "./githubAppOAuth"
import type { IssuedPreviewSession } from "./previewSession"

const DEFAULT_MAX_BODY_BYTES = 16 * 1024
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000

export type PreviewHttpHandler = (
  request: PreviewHttpRequest,
) => Promise<PreviewHttpResponse>

/**
 * Port for request metrics (docs/METRICS_DESIGN.md, M3). Optional: when it is
 * absent the server attaches nothing to a request. For every request exactly
 * one of `completed` (the response was handed to the socket, with the status
 * the server wrote) or `aborted` (the connection closed first, no response
 * completed) follows `started`. Implementations must not throw; the server
 * also guards every call, so a failing observer cannot change a response.
 */
export interface HttpRequestObserver {
  started(): void
  completed(info: {
    readonly method: string | undefined
    readonly url: string | undefined
    readonly status: number
    /**
     * Monotonic seconds, or undefined when it could not be measured (a clock
     * that threw, returned a non-finite value or went backwards). Never a
     * made-up 0: the response is still counted, the duration is not.
     */
    readonly durationSeconds: number | undefined
  }): void
  aborted(): void
}

export interface NodePreviewApiServerOptions {
  handlePreviewRequest: PreviewHttpHandler
  resolveRequester: (
    request: IncomingMessage,
  ) => PreviewRequester | Promise<PreviewRequester>
  beginGitHubAuth?: (request: IncomingMessage) => Promise<string>
  completeGitHubAuth?: (request: IncomingMessage) => Promise<string>
  /** Completes the GitHub App authorization-code flow and returns a
   * short-lived Peephole session. The request body contains only an
   * ephemeral authorization code, signed state, and PKCE verifier. */
  issueSession?: (
    request: IncomingMessage,
    body: unknown,
  ) => Promise<IssuedPreviewSession>
  isReady?: () => boolean | Promise<boolean>
  maxBodyBytes?: number
  requestTimeoutMs?: number
  httpObserver?: HttpRequestObserver
  /** Monotonic milliseconds; tests only. Defaults to performance.now. */
  monotonicNow?: () => number
}

export interface ListenOptions {
  host?: string
  port: number
}

export class NodePreviewApiServer {
  private readonly server: Server

  constructor(private readonly options: NodePreviewApiServerOptions) {
    const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
    const requestTimeoutMs =
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS

    if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes <= 0) {
      throw new Error("Preview API body limit must be a positive integer.")
    }

    if (!Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs <= 0) {
      throw new Error("Preview API request timeout must be a positive integer.")
    }

    const observer = options.httpObserver
    const monotonicNow = options.monotonicNow ?? (() => performance.now())
    this.server = createServer((request, response) => {
      if (observer) observeRequest(observer, monotonicNow, request, response)
      void this.handle(request, response, maxBodyBytes)
    })
    this.server.requestTimeout = requestTimeoutMs
    this.server.headersTimeout = Math.min(requestTimeoutMs, 10_000)
    this.server.keepAliveTimeout = 5_000
  }

  async listen({
    port,
    host = "127.0.0.1",
  }: ListenOptions): Promise<AddressInfo> {
    if (!Number.isInteger(port) || port < 0 || port > 65_535) {
      throw new Error("Preview API port is invalid.")
    }

    await new Promise<void>((resolve, reject) => {
      const handleError = (error: Error) => {
        this.server.off("listening", handleListening)
        reject(error)
      }
      const handleListening = () => {
        this.server.off("error", handleError)
        resolve()
      }

      this.server.once("error", handleError)
      this.server.once("listening", handleListening)
      this.server.listen(port, host)
    })

    const address = this.server.address()

    if (!address || typeof address === "string") {
      await this.close()
      throw new Error("Preview API did not receive a TCP address.")
    }

    return address
  }

  async close(): Promise<void> {
    if (!this.server.listening) {
      return
    }

    await new Promise<void>((resolve, reject) => {
      this.server.close((error) => (error ? reject(error) : resolve()))
    })
  }

  private async handle(
    request: IncomingMessage,
    response: ServerResponse,
    maxBodyBytes: number,
  ): Promise<void> {
    try {
      const path = getPath(request)

      if (request.method === "GET" && path === "/healthz") {
        sendJson(response, 200, { ok: true })
        return
      }

      if (request.method === "GET" && path === "/readyz") {
        const ready = (await this.options.isReady?.()) ?? true
        sendJson(response, ready ? 200 : 503, { ready })
        return
      }

      if (request.method === "GET" && path === "/v1/auth/github/start") {
        if (!this.options.beginGitHubAuth) {
          sendError(response, 404, "NOT_FOUND", "Endpoint not found.")
          return
        }

        sendRedirect(response, await this.options.beginGitHubAuth(request))
        return
      }

      if (request.method === "GET" && path === "/v1/auth/github/callback") {
        if (!this.options.completeGitHubAuth) {
          sendError(response, 404, "NOT_FOUND", "Endpoint not found.")
          return
        }

        sendRedirect(response, await this.options.completeGitHubAuth(request))
        return
      }

      if (request.method === "POST" && path === "/v1/auth/session") {
        if (!this.options.issueSession) {
          sendError(response, 404, "NOT_FOUND", "Endpoint not found.")
          return
        }

        const body = await readJsonBody(request, maxBodyBytes)
        const session = await this.options.issueSession(request, body)
        sendJson(response, 200, session)
        return
      }

      if (!isSupportedMethod(request.method)) {
        sendError(response, 405, "INVALID_REQUEST", "Method not allowed.", {
          allow: "GET, POST, DELETE",
        })
        return
      }

      const body =
        request.method === "POST"
          ? await readJsonBody(request, maxBodyBytes)
          : undefined
      const requester = await this.options.resolveRequester(request)
      const result = await this.options.handlePreviewRequest({
        method: request.method,
        path,
        headers: normalizeHeaders(request.headers),
        body,
        requester,
      })

      sendJson(response, result.status, result.body, result.headers)
    } catch (error) {
      if (
        error instanceof HttpIngressError ||
        error instanceof GitHubAppOAuthError
      ) {
        sendError(response, error.status, error.code, error.message)
        return
      }

      sendError(
        response,
        500,
        "INTERNAL_ERROR",
        "The preview service could not complete the request.",
      )
    }
  }
}

/** Attaches the metrics observer to one request; never throws, never alters the response. */
function observeRequest(
  observer: HttpRequestObserver,
  now: () => number,
  request: IncomingMessage,
  response: ServerResponse,
): void {
  // Reading the clock is separate from tracking the request: a clock failure
  // costs only the duration, never the in-flight release or the count.
  const readClock = (): number | undefined => {
    try {
      const value = now()
      return Number.isFinite(value) ? value : undefined
    } catch {
      return undefined
    }
  }
  const startedAt = readClock()
  try {
    observer.started()
  } catch {
    return
  }
  let settled = false
  const settle = (completed: boolean): void => {
    // exactly one release, whichever of finish/close comes first (or both)
    if (settled) return
    settled = true
    try {
      if (!completed) {
        observer.aborted()
        return
      }
      const endedAt = readClock()
      observer.completed({
        method: request.method,
        url: request.url,
        status: response.statusCode,
        durationSeconds:
          startedAt !== undefined &&
          endedAt !== undefined &&
          endedAt >= startedAt
            ? (endedAt - startedAt) / 1000
            : undefined,
      })
    } catch {
      // metrics never affect the response
    }
  }
  response.once("finish", () => settle(true))
  response.once("close", () => settle(false))
}

function sendRedirect(response: ServerResponse, location: string): void {
  if (response.headersSent || response.destroyed) return

  response.writeHead(302, {
    location,
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "content-length": "0",
  })
  response.end()
}

/** Thrown by resolveRequester or request parsing to short-circuit straight
 * to an error response, bypassing handlePreviewRequest entirely (used for
 * malformed requests and, now, authentication failures). */
export class HttpIngressError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: PreviewApiErrorCode = "INVALID_REQUEST",
  ) {
    super(message)
    this.name = "HttpIngressError"
  }
}

function getPath(request: IncomingMessage): string {
  try {
    return new URL(request.url ?? "/", "http://localhost").pathname
  } catch {
    throw new HttpIngressError(400, "Request URL is invalid.")
  }
}

function isSupportedMethod(
  method: string | undefined,
): method is PreviewHttpRequest["method"] {
  return method === "GET" || method === "POST" || method === "DELETE"
}

async function readJsonBody(
  request: IncomingMessage,
  maxBodyBytes: number,
): Promise<unknown> {
  const contentType = request.headers["content-type"]?.split(";", 1)[0]?.trim()

  if (contentType !== "application/json") {
    throw new HttpIngressError(415, "Content-Type must be application/json.")
  }

  const chunks: Buffer[] = []
  let totalBytes = 0

  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    totalBytes += buffer.byteLength

    if (totalBytes > maxBodyBytes) {
      throw new HttpIngressError(413, "Request body is too large.")
    }

    chunks.push(buffer)
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown
  } catch {
    throw new HttpIngressError(400, "Request body must be valid JSON.")
  }
}

function normalizeHeaders(
  headers: IncomingHttpHeaders,
): Readonly<Record<string, string | undefined>> {
  return Object.fromEntries(
    Object.entries(headers).map(([key, value]) => [
      key,
      Array.isArray(value) ? value.join(", ") : value,
    ]),
  )
}

function sendError(
  response: ServerResponse,
  status: number,
  code: PreviewApiErrorCode,
  message: string,
  headers: Record<string, string> = {},
): void {
  sendJson(response, status, { error: { code, message } }, headers)
}

function sendJson(
  response: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  if (response.headersSent || response.destroyed) {
    return
  }

  const payload = JSON.stringify(body)
  response.writeHead(status, {
    ...headers,
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  })
  response.end(payload)
}
