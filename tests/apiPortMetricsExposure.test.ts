import { createHash } from "node:crypto"
import { afterEach, describe, expect, it } from "vitest"

import { composeMetricsRuntime } from "../services/observability/metricsRuntime"
import { PreviewControlPlane } from "../services/preview-api/controlPlane"
import {
  FixedWindowPreviewQuota,
  HmacPreviewArtifactSigner,
  InMemoryPreviewArtifactCache,
  InMemoryPreviewJobStore,
  InMemoryPreviewQueue,
} from "../services/preview-api/inMemoryAdapters"
import { PreviewSessionIssuer } from "../services/preview-api/previewSession"
import { PreviewSessionAuth } from "../services/preview-api/previewSessionAuth"
import {
  startNodePreviewApi,
  type RunningNodePreviewApi,
} from "../services/preview-api/startNodeServer"
import { createWorkerMetrics } from "../services/preview-worker/workerMetrics"
import { parseExposition } from "./support/prometheusTextParser"
import { freeLoopbackPort } from "./support/serverCrashHarness"

/**
 * Characterisation of the REAL API stack (real router, real session
 * authentication, in-memory control plane) for GET /metrics on the API port.
 *
 * Observed contract, which this test pins and does not change: the API
 * resolves the requester BEFORE it routes, so an unauthenticated request to any
 * path that is not one of the few public ones (healthz, readyz, the login
 * routes) is answered 401 by authentication, regardless of whether the path
 * exists. An authenticated request to an unregistered path (including
 * /metrics) is 404. The important property is not the status code but that the
 * API port never returns a Prometheus exposition.
 */
const SECRET = "s".repeat(48)

interface Seen {
  status: number
  contentType: string | null
  bodyHash: string
  json: unknown
  text: string
}

const sha = (text: string) => createHash("sha256").update(text).digest("hex")

describe("GET /metrics on the real API port", () => {
  const servers: RunningNodePreviewApi[] = []
  const stops: Array<() => Promise<void>> = []
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => server.stop()))
    await Promise.all(stops.splice(0).map((stop) => stop()))
  })

  async function startApi() {
    const issuer = new PreviewSessionIssuer(SECRET)
    const auth = new PreviewSessionAuth(issuer)
    const resolved: string[] = []
    const controlPlane = new PreviewControlPlane(
      {
        resolve: () => Promise.reject(new Error("no plan resolution here")),
      },
      new InMemoryPreviewJobStore(),
      new InMemoryPreviewQueue(),
      new InMemoryPreviewArtifactCache(),
      new HmacPreviewArtifactSigner(
        "peephole.run",
        "test-signing-secret-with-at-least-32-bytes",
      ),
      new FixedWindowPreviewQuota(),
      { runnerVersion: "runner-v1", createId: () => "job-00000001" },
    )
    const api = await startNodePreviewApi({
      controlPlane,
      config: {
        host: "127.0.0.1",
        port: 0,
        maxBodyBytes: 16 * 1024,
        requestTimeoutMs: 15_000,
      },
      resolveRequester: (request) => {
        resolved.push(request.url ?? "")
        return auth.resolve(request)
      },
      isReady: () => true,
    })
    servers.push(api)
    const token = (await issuer.issue("test-subject-1")).token
    const get = async (path: string, authenticated: boolean): Promise<Seen> => {
      const response = await fetch(
        `http://127.0.0.1:${String(api.address.port)}${path}`,
        authenticated ? { headers: { authorization: `Bearer ${token}` } } : {},
      )
      const text = await response.text()
      let json: unknown
      try {
        json = JSON.parse(text)
      } catch {
        json = null
      }
      return {
        status: response.status,
        contentType: response.headers.get("content-type"),
        bodyHash: sha(text),
        json,
        text,
      }
    }
    return { get, resolved }
  }

  const notAnExposition = (seen: Seen) => {
    expect(seen.contentType ?? "").not.toMatch(/text\/plain/i)
    expect(seen.contentType ?? "").toMatch(/application\/json/i)
    expect(seen.json).not.toBeNull()
    expect(seen.text).not.toMatch(/^# (HELP|TYPE) /m)
    expect(seen.text).not.toContain("peephole_")
    // the strict exposition parser must reject it (a JSON error object is not exposition text)
    expect(() => {
      const families = parseExposition(seen.text)
      if (families.length === 0) throw new Error("no families")
    }).toThrow()
  }

  it("compares status, content type, contract and body hash across the four combinations", async () => {
    const { get } = await startApi()
    const unauthMetrics = await get("/metrics", false)
    const unauthOther = await get("/v1/not-a-registered-route", false)
    const authMetrics = await get("/metrics", true)
    const authOther = await get("/v1/not-a-registered-route", true)

    for (const seen of [unauthMetrics, unauthOther, authMetrics, authOther])
      notAnExposition(seen)

    // unauthenticated: authentication answers first, and for /metrics exactly as for any other path
    expect(unauthMetrics.status).toBe(401)
    expect(unauthOther.status).toBe(401)
    expect(unauthMetrics.contentType).toBe(unauthOther.contentType)
    expect(unauthMetrics.bodyHash).toBe(unauthOther.bodyHash)
    expect((unauthMetrics.json as { error: { code: string } }).error.code).toBe(
      "UNAUTHORIZED",
    )

    // authenticated: the router finds no route, for /metrics as for any other unregistered path
    expect(authMetrics.status).toBe(404)
    expect(authOther.status).toBe(404)
    expect(authMetrics.contentType).toBe(authOther.contentType)
    expect(authMetrics.bodyHash).toBe(authOther.bodyHash)
    expect((authMetrics.json as { error: { code: string } }).error.code).toBe(
      "NOT_FOUND",
    )

    // the two outcomes differ from each other, so the equalities above are not vacuous
    expect(unauthMetrics.bodyHash).not.toBe(authMetrics.bodyHash)
  })

  it("shows that authentication runs before routing: the requester is resolved for /metrics, never for the public routes", async () => {
    const { get, resolved } = await startApi()
    await get("/healthz", false)
    await get("/readyz", false)
    expect(resolved).toEqual([])
    await get("/metrics", false)
    await get("/v1/not-a-registered-route", false)
    await get("/metrics", true)
    expect(resolved).toEqual([
      "/metrics",
      "/v1/not-a-registered-route",
      "/metrics",
    ])
  })

  it("a query string or a trailing path does not turn the API into a metrics endpoint", async () => {
    const { get } = await startApi()
    for (const path of [
      "/metrics?format=prometheus",
      "/metrics/",
      "/Metrics",
      "//metrics",
    ])
      for (const authenticated of [false, true]) {
        const seen = await get(path, authenticated)
        expect([401, 404]).toContain(seen.status)
        notAnExposition(seen)
      }
  })

  it("with the metrics listener running in the same process the API port answers exactly the same, and only the metrics port serves the exposition", async () => {
    const baseline = await startApi()
    const before = {
      unauth: await baseline.get("/metrics", false),
      auth: await baseline.get("/metrics", true),
    }
    for (const server of servers.splice(0)) await server.stop()

    const port = await freeLoopbackPort()
    const runtime = composeMetricsRuntime({
      env: {
        PEEPHOLE_METRICS: "1",
        PEEPHOLE_METRICS_PORT: String(port),
      } as NodeJS.ProcessEnv,
      otherPorts: [],
      workerMetrics: createWorkerMetrics(),
      version: () => "0.3.1",
      log: () => undefined,
    })
    stops.push(() => runtime.stop())
    await runtime.start()
    expect(runtime.listening).toBe(true)

    const withMetrics = await startApi()
    const unauth = await withMetrics.get("/metrics", false)
    const auth = await withMetrics.get("/metrics", true)
    expect(unauth.bodyHash).toBe(before.unauth.bodyHash)
    expect(auth.bodyHash).toBe(before.auth.bodyHash)
    expect(unauth.status).toBe(before.unauth.status)
    expect(auth.status).toBe(before.auth.status)
    notAnExposition(unauth)
    notAnExposition(auth)

    const exposition = await fetch(`http://127.0.0.1:${String(port)}/metrics`)
    expect(exposition.status).toBe(200)
    expect(parseExposition(await exposition.text()).length).toBeGreaterThan(0)
  })
})
