import type { HttpRequestObserver } from "../preview-api/nodeHttpServer"
import type {
  PreviewAdmissionObserver,
  PreviewAdmissionOutcome,
} from "../preview-api/http"
import type { MetricsRegistry } from "./metricsRegistry"

/**
 * HTTP and admission metrics (M3, docs/METRICS_DESIGN.md 6.3).
 *
 * Everything a label can say is a literal in this file: the route is one of a
 * closed set chosen from the method and the *shape* of the path (never the raw
 * path), the status class one of four, the admission result one of thirteen.
 * No user input, id, repository, query string, header or credential is ever
 * read into a label. Pure code: no I/O, no timers, no clock of its own (the
 * server measures with a monotonic clock and passes the duration).
 */

export const HTTP_ROUTES = [
  "healthz",
  "readyz",
  "auth_github_start",
  "auth_github_callback",
  "auth_session",
  "preview_jobs_create",
  "preview_jobs_item",
  "fullstack_previews_create",
  "fullstack_previews_item",
  "backend_runtimes_create",
  "backend_runtimes_item",
  "github_gateway",
  "other",
] as const
export type HttpRoute = (typeof HTTP_ROUTES)[number]

/** healthz and readyz are counted but not timed (docs 6.3). */
export const HTTP_TIMED_ROUTES = [
  "auth_github_start",
  "auth_github_callback",
  "auth_session",
  "preview_jobs_create",
  "preview_jobs_item",
  "fullstack_previews_create",
  "fullstack_previews_item",
  "backend_runtimes_create",
  "backend_runtimes_item",
  "github_gateway",
  "other",
] as const

export const HTTP_STATUS_CLASSES = ["2xx", "3xx", "4xx", "5xx"] as const
export type HttpStatusClass = (typeof HTTP_STATUS_CLASSES)[number]

export const HTTP_DURATION_BUCKETS_SECONDS = [
  0.005, 0.025, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
] as const

export const ADMISSION_FAMILIES = ["static"] as const
export const ADMISSION_RESULTS = [
  "created_miss",
  "created_hit",
  "replay",
  "INVALID_REQUEST",
  "UNAUTHORIZED",
  "UNSUPPORTED_REPOSITORY",
  "NOT_FOUND",
  "FORBIDDEN",
  "CONFLICT",
  "RATE_LIMITED",
  "INVALID_TRANSITION",
  "UPSTREAM_UNAVAILABLE",
  "INTERNAL_ERROR",
] as const

export const HTTP_REQUESTS = "peephole_http_requests_total"
export const HTTP_DURATION = "peephole_http_request_duration_seconds"
export const HTTP_IN_FLIGHT = "peephole_http_requests_in_flight"
export const ADMISSION = "peephole_admission_total"

// Path shapes of the routes. They mirror the handlers' own patterns; the drift
// test (tests/httpMetrics.test.ts) compares them with the real predicates.
const JOB_ITEM = /^\/v1\/preview-jobs\/[a-z\d-]{8,64}$/i
const FULLSTACK_ITEM = /^\/v1\/fullstack-previews\/[a-z\d-]{8,64}$/i
const BACKEND_ITEM = /^\/v1\/backend-runtimes\/[a-z\d-]{8,64}$/i
const GITHUB_GATEWAY_PATH = "/v1/github/rest"

/**
 * The same pathname the server routes on (`new URL(url, "http://localhost")`),
 * or undefined when that fails (the server answers 400 for it).
 */
function pathnameOf(url: string | undefined): string | undefined {
  try {
    return new URL(url ?? "/", "http://localhost").pathname
  } catch {
    return undefined
  }
}

/** Never throws; anything that matches no route is `other`. */
export function classifyHttpRoute(
  method: string | undefined,
  url: string | undefined,
): HttpRoute {
  const path = pathnameOf(url)
  if (path === undefined) return "other"
  if (method === "GET") {
    if (path === "/healthz") return "healthz"
    if (path === "/readyz") return "readyz"
    if (path === "/v1/auth/github/start") return "auth_github_start"
    if (path === "/v1/auth/github/callback") return "auth_github_callback"
    if (JOB_ITEM.test(path)) return "preview_jobs_item"
    if (FULLSTACK_ITEM.test(path)) return "fullstack_previews_item"
    if (BACKEND_ITEM.test(path)) return "backend_runtimes_item"
    return "other"
  }
  if (method === "POST") {
    if (path === "/v1/auth/session") return "auth_session"
    if (path === "/v1/preview-jobs") return "preview_jobs_create"
    if (path === "/v1/fullstack-previews") return "fullstack_previews_create"
    if (path === "/v1/backend-runtimes") return "backend_runtimes_create"
    if (path === GITHUB_GATEWAY_PATH) return "github_gateway"
    return "other"
  }
  if (method === "DELETE") {
    if (JOB_ITEM.test(path)) return "preview_jobs_item"
    if (FULLSTACK_ITEM.test(path)) return "fullstack_previews_item"
    if (BACKEND_ITEM.test(path)) return "backend_runtimes_item"
  }
  return "other"
}

export function statusClassOf(status: number): HttpStatusClass | undefined {
  if (!Number.isInteger(status)) return undefined
  if (status >= 200 && status < 300) return "2xx"
  if (status >= 300 && status < 400) return "3xx"
  if (status >= 400 && status < 500) return "4xx"
  if (status >= 500 && status < 600) return "5xx"
  return undefined
}

const TIMED = new Set<string>(HTTP_TIMED_ROUTES)

export interface HttpMetrics {
  readonly http: HttpRequestObserver
  readonly admission: PreviewAdmissionObserver
}

/**
 * Observers that write into a registry created from `httpMetricDefinitions()`.
 * They never throw (the registry rejects bad input instead) and do no I/O.
 */
export function createHttpMetrics(registry: MetricsRegistry): HttpMetrics {
  let inFlight = 0
  const publish = (): void => {
    registry.set(HTTP_IN_FLIGHT, undefined, inFlight)
  }
  publish()
  const release = (): void => {
    // never below zero, so a repeated call cannot make the gauge negative
    if (inFlight > 0) inFlight -= 1
    publish()
  }
  return {
    http: {
      started() {
        inFlight += 1
        publish()
      },
      completed(info) {
        release()
        const statusClass = statusClassOf(info.status)
        // A status outside 2xx-5xx is not a response this server sends: record nothing rather than guess.
        if (statusClass === undefined) return
        const route = classifyHttpRoute(info.method, info.url)
        registry.inc(HTTP_REQUESTS, { route, status_class: statusClass })
        // an unmeasured duration is skipped, never recorded as 0
        if (
          TIMED.has(route) &&
          info.durationSeconds !== undefined &&
          Number.isFinite(info.durationSeconds) &&
          info.durationSeconds >= 0
        )
          registry.observe(HTTP_DURATION, { route }, info.durationSeconds)
      },
      aborted() {
        // no response was completed: nothing is counted, only the gauge goes back
        release()
      },
    },
    admission: {
      record(outcome: PreviewAdmissionOutcome) {
        registry.inc(ADMISSION, { family: "static", result: outcome })
      },
    },
  }
}
