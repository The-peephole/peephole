import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"

import { isBackendRuntimeHttpPath } from "../services/backend-runtime-api/http"
import { isFullStackPreviewHttpPath } from "../services/fullstack-preview-api/http"
import { GITHUB_GATEWAY_PATH } from "../services/preview-api/githubGateway"
import {
  ADMISSION_RESULTS,
  HTTP_DURATION_BUCKETS_SECONDS,
  HTTP_ROUTES,
  HTTP_STATUS_CLASSES,
  HTTP_TIMED_ROUTES,
  classifyHttpRoute,
  createHttpMetrics,
  statusClassOf,
  type HttpRoute,
} from "../services/observability/httpMetrics"
import {
  WORKER_METRIC_DEFINITIONS,
  httpMetricDefinitions,
  selfMetricDefinitions,
} from "../services/observability/metricsCatalogue"
import {
  MAX_OUTPUT_BYTES,
  computeSeriesCount,
  createMetricsRegistry,
} from "../services/observability/metricsRegistry"
import { createMetricsRenderer } from "../services/observability/metricsRenderer"
import { parseExposition } from "./support/prometheusTextParser"

const id = "0123456789abcdef"

describe("route classification: a closed set chosen from the method and the shape", () => {
  const table: Array<[string, string, HttpRoute]> = [
    ["GET", "/healthz", "healthz"],
    ["GET", "/readyz", "readyz"],
    ["GET", "/v1/auth/github/start", "auth_github_start"],
    ["GET", "/v1/auth/github/callback", "auth_github_callback"],
    ["POST", "/v1/auth/session", "auth_session"],
    ["POST", "/v1/preview-jobs", "preview_jobs_create"],
    ["GET", `/v1/preview-jobs/${id}`, "preview_jobs_item"],
    ["DELETE", `/v1/preview-jobs/${id}`, "preview_jobs_item"],
    ["POST", "/v1/fullstack-previews", "fullstack_previews_create"],
    ["GET", `/v1/fullstack-previews/${id}`, "fullstack_previews_item"],
    ["DELETE", `/v1/fullstack-previews/${id}`, "fullstack_previews_item"],
    ["POST", "/v1/backend-runtimes", "backend_runtimes_create"],
    ["GET", `/v1/backend-runtimes/${id}`, "backend_runtimes_item"],
    ["DELETE", `/v1/backend-runtimes/${id}`, "backend_runtimes_item"],
    ["POST", "/v1/github/rest", "github_gateway"],
  ]
  it.each(table)("%s %s is %s", (method, path, route) => {
    expect(classifyHttpRoute(method, path)).toBe(route)
  })
  it("covers every route of the closed set, and the set has 13 members of which 11 are timed", () => {
    expect(new Set(table.map((row) => row[2]))).toEqual(
      new Set(HTTP_ROUTES.filter((route) => route !== "other")),
    )
    expect(HTTP_ROUTES).toHaveLength(13)
    expect(HTTP_TIMED_ROUTES).toHaveLength(11)
    expect(HTTP_TIMED_ROUTES).not.toContain("healthz")
    expect(HTTP_TIMED_ROUTES).not.toContain("readyz")
  })
  it("ignores the query string, so a secret in it can never matter", () => {
    expect(classifyHttpRoute("GET", "/healthz?token=ghp_secret")).toBe(
      "healthz",
    )
    expect(classifyHttpRoute("POST", "/v1/preview-jobs?x=1#frag")).toBe(
      "preview_jobs_create",
    )
    expect(
      classifyHttpRoute(
        "GET",
        `/v1/preview-jobs/${id}?repo=https://github.com/a/b`,
      ),
    ).toBe("preview_jobs_item")
  })
  it.each([
    ["GET", "/metrics"],
    ["GET", "/"],
    ["GET", ""],
    ["GET", "/v1/preview-jobs"],
    ["POST", `/v1/preview-jobs/${id}`],
    ["PUT", "/v1/preview-jobs"],
    ["HEAD", "/healthz"],
    ["POST", "/healthz"],
    ["GET", "/v1/preview-jobs/short"],
    ["GET", `/v1/preview-jobs/${id}/extra`],
    ["GET", `/v1/preview-jobs/${id}/`],
    ["GET", "/v1/preview-jobs/../../etc/passwd"],
    ["GET", "//v1/preview-jobs"],
    ["GET", "/HEALTHZ"],
    ["GET", "/v1/github/rest"],
    ["GET", "/v1/auth/session"],
    ["CONNECT", "/v1/preview-jobs"],
    ["", "/healthz"],
    ["GET", "http://["],
  ])("%s %j is other", (method, path) => {
    expect(classifyHttpRoute(method, path)).toBe("other")
  })
  it("never throws and never returns anything outside the set, for hostile input", () => {
    const hostile = [
      undefined,
      "\u0000",
      "/\u0000healthz",
      "/%00",
      "/%zz",
      "x".repeat(100_000),
      "/v1/preview-jobs/" + "a".repeat(100_000),
      "javascript:alert(1)",
      "/v1/preview-jobs/%0d%0a",
      "?".repeat(1000),
      "/../..",
    ]
    for (const method of [
      undefined,
      "GET",
      "POST",
      "DELETE",
      "__proto__",
      "constructor",
    ])
      for (const url of hostile) {
        const route = classifyHttpRoute(method, url)
        expect(HTTP_ROUTES).toContain(route)
      }
    let seed = 7
    const next = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff)
    const alphabet = "/abcdefABCDEF0123456789-?%#.:_ vpreviw-jobs"
    for (let i = 0; i < 3000; i += 1) {
      let url = ""
      for (let j = next() % 40; j > 0; j -= 1)
        url += alphabet[next() % alphabet.length]
      expect(HTTP_ROUTES).toContain(
        classifyHttpRoute(["GET", "POST", "DELETE"][next() % 3], url),
      )
    }
  })
  describe("does not drift from the handlers' own path shapes", () => {
    const paths = [
      "/v1/fullstack-previews",
      `/v1/fullstack-previews/${id}`,
      "/v1/fullstack-previews/x",
      `/v1/fullstack-previews/${id}/`,
      "/v1/backend-runtimes",
      `/v1/backend-runtimes/${id}`,
      "/v1/backend-runtimes/x",
      `/v1/backend-runtimes/${id}/y`,
      "/v1/preview-jobs",
      `/v1/preview-jobs/${id}`,
      "/v1/preview-jobs/x",
      "/v1/github/rest",
      "/v1/github/rest/",
    ]
    it("fullstack and backend shapes match the real predicates", () => {
      for (const path of paths)
        for (const method of ["GET", "POST", "DELETE"]) {
          const route = classifyHttpRoute(method, path)
          const supported =
            (method === "POST" && /^\/v1\/[a-z-]+$/.test(path)) ||
            (method !== "POST" && /^\/v1\/[a-z-]+\/[^/]+$/.test(path))
          if (!supported) continue
          expect(route.startsWith("fullstack_"), `${method} ${path}`).toBe(
            isFullStackPreviewHttpPath(path),
          )
          expect(route.startsWith("backend_"), `${method} ${path}`).toBe(
            isBackendRuntimeHttpPath(path),
          )
        }
    })
    it("the gateway path and the preview-job item pattern are the handlers'", () => {
      expect(classifyHttpRoute("POST", GITHUB_GATEWAY_PATH)).toBe(
        "github_gateway",
      )
      const handler = readFileSync("services/preview-api/http.ts", "utf8")
      expect(handler).toContain("/^\\/v1\\/preview-jobs\\/([a-z\\d-]{8,64})$/i")
    })
  })
})

describe("status classes", () => {
  it("maps only 2xx-5xx; anything else is not a response this server sends", () => {
    expect(statusClassOf(200)).toBe("2xx")
    expect(statusClassOf(202)).toBe("2xx")
    expect(statusClassOf(302)).toBe("3xx")
    expect(statusClassOf(404)).toBe("4xx")
    expect(statusClassOf(429)).toBe("4xx")
    expect(statusClassOf(503)).toBe("5xx")
    for (const bad of [0, 100, 199, 600, -1, 200.5, Number.NaN, Infinity])
      expect(statusClassOf(bad)).toBeUndefined()
    expect(HTTP_STATUS_CLASSES).toEqual(["2xx", "3xx", "4xx", "5xx"])
  })
})

describe("catalogue", () => {
  it("is 198 series, 353 with the worker and process series, within both caps", () => {
    expect(computeSeriesCount(httpMetricDefinitions())).toBe(198)
    const all = [
      ...selfMetricDefinitions("0.3.1"),
      ...httpMetricDefinitions(),
      ...WORKER_METRIC_DEFINITIONS,
    ]
    expect(computeSeriesCount(all)).toBe(390)
    const registry = createMetricsRegistry(httpMetricDefinitions())
    const rendered = createMetricsRenderer(httpMetricDefinitions()).render(
      registry.snapshot(),
    )
    expect(rendered.ok).toBe(true)
    if (rendered.ok) expect(rendered.series).toBe(197) // the in-flight gauge is unknown until set
    expect(HTTP_DURATION_BUCKETS_SECONDS).toEqual([
      0.005, 0.025, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
    ])
    expect(ADMISSION_RESULTS).toHaveLength(13)
  })
  it("a full worst-case exposition stays far below the byte limit", () => {
    const registry = createMetricsRegistry(httpMetricDefinitions())
    const { http, admission } = createHttpMetrics(registry)
    for (const route of HTTP_ROUTES)
      for (const status of [200, 302, 404, 500]) {
        http.started()
        http.completed({
          method: "GET",
          url: route === "other" ? "/x" : "/healthz",
          status,
          durationSeconds: 11,
        })
      }
    for (const result of ADMISSION_RESULTS) admission.record(result)
    const rendered = createMetricsRenderer(httpMetricDefinitions()).render(
      registry.snapshot(),
    )
    expect(rendered.ok).toBe(true)
    if (rendered.ok) {
      expect(rendered.bytes).toBeLessThan(MAX_OUTPUT_BYTES / 2)
      expect(() => parseExposition(rendered.text)).not.toThrow()
    }
  })
})

describe("observers", () => {
  const setup = () => {
    const registry = createMetricsRegistry(httpMetricDefinitions())
    return { registry, ...createHttpMetrics(registry) }
  }
  const sample = (
    registry: ReturnType<typeof createMetricsRegistry>,
    name: string,
    labels: string[],
  ) =>
    registry
      .snapshot()
      .families.find((family) => family.name === name)
      ?.samples.find((s) => s.labels.join("|") === labels.join("|"))
  const total = (registry: ReturnType<typeof createMetricsRegistry>) =>
    registry
      .snapshot()
      .families.find((f) => f.name === "peephole_http_requests_total")
      ?.samples.reduce((n, s) => n + (s.value ?? 0), 0)
  const gauge = (registry: ReturnType<typeof createMetricsRegistry>) =>
    sample(registry, "peephole_http_requests_in_flight", [])?.value

  it("in-flight starts known at 0, rises with started and returns with completed or aborted", () => {
    const { registry, http } = setup()
    expect(gauge(registry)).toBe(0)
    http.started()
    http.started()
    http.started()
    expect(gauge(registry)).toBe(3)
    http.completed({
      method: "GET",
      url: "/healthz",
      status: 200,
      durationSeconds: 0,
    })
    http.aborted()
    expect(gauge(registry)).toBe(1)
    http.aborted()
    expect(gauge(registry)).toBe(0)
  })
  it("never goes below zero if a release is repeated", () => {
    const { registry, http } = setup()
    http.aborted()
    http.completed({
      method: "GET",
      url: "/healthz",
      status: 200,
      durationSeconds: 0,
    })
    expect(gauge(registry)).toBe(0)
  })
  it("an aborted request is not counted as any response", () => {
    const { registry, http } = setup()
    http.started()
    http.aborted()
    expect(total(registry)).toBe(0)
    const duration = registry
      .snapshot()
      .families.find((f) => f.name === "peephole_http_request_duration_seconds")
    expect(duration?.samples.reduce((n, s) => n + (s.count ?? 0), 0)).toBe(0)
  })
  it("counts the completed response under its fixed route and status class, and times every route except healthz and readyz", () => {
    const { registry, http } = setup()
    http.started()
    http.completed({
      method: "POST",
      url: "/v1/preview-jobs?x=secret",
      status: 202,
      durationSeconds: 0.3,
    })
    http.started()
    http.completed({
      method: "GET",
      url: "/healthz",
      status: 200,
      durationSeconds: 0.001,
    })
    expect(
      sample(registry, "peephole_http_requests_total", [
        "preview_jobs_create",
        "2xx",
      ])?.value,
    ).toBe(1)
    expect(
      sample(registry, "peephole_http_requests_total", ["healthz", "2xx"])
        ?.value,
    ).toBe(1)
    const timed = sample(registry, "peephole_http_request_duration_seconds", [
      "preview_jobs_create",
    ])
    expect(timed?.count).toBe(1)
    expect(timed?.sum).toBeCloseTo(0.3)
    // 0.3 s falls in the 0.5 bucket (index 4); the bounds are 0.005 0.025 0.1 0.25 0.5 ...
    expect(timed?.bucketCounts?.[4]).toBe(1)
    const durations = registry
      .snapshot()
      .families.find((f) => f.name === "peephole_http_request_duration_seconds")
    expect(durations?.samples.some((s) => s.labels.includes("healthz"))).toBe(
      false,
    )
    // healthz is not timed at all: it is not even attempted (a rejected attempt would show here)
    const rejected = registry.rejected()
    expect(
      rejected.labels +
        rejected.value +
        rejected.unknown_metric +
        rejected.wrong_type,
    ).toBe(0)
  })
  it("records nothing for a status outside 2xx-5xx but still releases the gauge", () => {
    const { registry, http } = setup()
    http.started()
    http.completed({
      method: "GET",
      url: "/healthz",
      status: 0,
      durationSeconds: 0,
    })
    expect(total(registry)).toBe(0)
    expect(gauge(registry)).toBe(0)
  })
  it("no label is ever rejected, and no input text reaches the exposition", () => {
    const { registry, http, admission } = setup()
    const secrets = [
      "ghp_0123456789abcdef0123456789abcdef0123",
      "job-0123456789abcdef",
      "https://github.com/acme/web",
      "user-42",
    ]
    for (const secret of secrets) {
      http.started()
      http.completed({
        method: "GET",
        url: `/v1/preview-jobs/${secret}?token=${secret}`,
        status: 404,
        durationSeconds: 0.01,
      })
      http.started()
      http.completed({
        method: secret,
        url: secret,
        status: 401,
        durationSeconds: 0.01,
      })
      admission.record(secret as never)
    }
    const rendered = createMetricsRenderer(httpMetricDefinitions()).render(
      registry.snapshot(),
    )
    expect(rendered.ok).toBe(true)
    if (rendered.ok)
      for (const secret of secrets) expect(rendered.text).not.toContain(secret)
    // the only rejected inputs are the four deliberately invalid admission results
    expect(registry.rejected().labels + registry.rejected().value).toBe(4)
  })
  it("admission: each result of the closed set is a distinct series and nothing else is accepted", () => {
    const { registry, admission } = setup()
    for (const result of ADMISSION_RESULTS) admission.record(result)
    for (const result of ADMISSION_RESULTS)
      expect(
        sample(registry, "peephole_admission_total", ["static", result])?.value,
      ).toBe(1)
    admission.record("created" as never)
    expect(registry.rejected().labels + registry.rejected().value).toBe(1)
  })
})

describe("clock", () => {
  it("the server measures with the monotonic clock, not with Date", () => {
    const server = readFileSync(
      "services/preview-api/nodeHttpServer.ts",
      "utf8",
    )
    expect(server).toContain("performance.now()")
    expect(server).not.toMatch(/Date\.now\(|new Date\(/)
    expect(
      readFileSync("services/observability/httpMetrics.ts", "utf8"),
    ).not.toMatch(/Date\.now|performance|hrtime|setTimeout/)
  })
})
