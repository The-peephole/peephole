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
import type { BuildPlan } from "../types/preview"
import { parseExposition } from "./support/prometheusTextParser"
import { freeLoopbackPort } from "./support/serverCrashHarness"

const repository = {
  repositoryId: 1,
  owner: "acme",
  name: "web",
  commitSha: "0123456789abcdef0123456789abcdef01234567",
}
const plan: BuildPlan = {
  contractVersion: "static-v1",
  repository,
  sourceRoot: ".",
  packageManager: "npm",
  installCommand: "npm ci",
  buildCommand: "npm run build",
  outputDirectory: "dist",
}

describe("M3 through the real API stack and the metrics listener", () => {
  const apis: RunningNodePreviewApi[] = []
  const stops: Array<() => Promise<void>> = []
  afterEach(async () => {
    await Promise.all(apis.splice(0).map((api) => api.stop()))
    await Promise.all(stops.splice(0).map((stop) => stop()))
  })

  async function boot(metricsOn: boolean) {
    const port = await freeLoopbackPort()
    const runtime = composeMetricsRuntime({
      env: (metricsOn
        ? { PEEPHOLE_METRICS: "1", PEEPHOLE_METRICS_PORT: String(port) }
        : {}) as NodeJS.ProcessEnv,
      otherPorts: [],
      workerMetrics: createWorkerMetrics(),
      version: () => "0.3.1",
      log: () => undefined,
    })
    stops.push(() => runtime.stop())
    await runtime.start()
    const issuer = new PreviewSessionIssuer("s".repeat(48))
    const auth = new PreviewSessionAuth(issuer)
    const api = await startNodePreviewApi({
      controlPlane: new PreviewControlPlane(
        { resolve: () => Promise.resolve(plan) },
        new InMemoryPreviewJobStore(),
        new InMemoryPreviewQueue(),
        new InMemoryPreviewArtifactCache(),
        new HmacPreviewArtifactSigner(
          "peephole.run",
          "test-signing-secret-with-at-least-32-bytes",
        ),
        new FixedWindowPreviewQuota(),
        { runnerVersion: "runner-v1" },
      ),
      config: {
        host: "127.0.0.1",
        port: 0,
        maxBodyBytes: 16 * 1024,
        requestTimeoutMs: 15_000,
      },
      resolveRequester: (request) => auth.resolve(request),
      isReady: () => true,
      httpObserver: runtime.http,
      admissionObserver: runtime.admission,
    })
    apis.push(api)
    const token = (await issuer.issue("test-subject-1")).token
    const base = `http://127.0.0.1:${String(api.address.port)}`
    const create = (key: string | null, authenticated = true) =>
      fetch(`${base}/v1/preview-jobs`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(key ? { "idempotency-key": key } : {}),
          ...(authenticated ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ repository, contractVersion: "static-v1" }),
      })
    const scrape = async () =>
      (await fetch(`http://127.0.0.1:${String(port)}/metrics`)).text()
    return { runtime, create, scrape, base, token }
  }

  it("counts HTTP responses and admission results separately, and an unauthenticated request is not an admission", async () => {
    const m = await boot(true)
    expect((await m.create("request-0000000001")).status).toBe(202)
    expect((await m.create("request-0000000001")).status).toBe(200)
    expect((await m.create(null)).status).toBe(400)
    expect((await m.create("request-0000000002", false)).status).toBe(401)
    await new Promise((resolve) => setTimeout(resolve, 60))
    const text = await m.scrape()
    parseExposition(text)
    const line = (needle: string) =>
      text.split("\n").find((l) => l.startsWith(needle))
    // 4 HTTP requests to the create route: 202 and 200 (2xx x2), 400 and 401 (4xx x2)
    expect(
      line(
        'peephole_http_requests_total{route="preview_jobs_create",status_class="2xx"}',
      ),
    ).toMatch(/ 2$/)
    expect(
      line(
        'peephole_http_requests_total{route="preview_jobs_create",status_class="4xx"}',
      ),
    ).toMatch(/ 2$/)
    // 3 admission decisions: the 401 never reached the handler; one job was created, one replayed
    expect(
      line('peephole_admission_total{family="static",result="created_miss"}'),
    ).toMatch(/ 1$/)
    expect(
      line('peephole_admission_total{family="static",result="replay"}'),
    ).toMatch(/ 1$/)
    expect(
      line(
        'peephole_admission_total{family="static",result="INVALID_REQUEST"}',
      ),
    ).toMatch(/ 1$/)
    expect(
      line('peephole_admission_total{family="static",result="UNAUTHORIZED"}'),
    ).toMatch(/ 0$/)
    expect(line("peephole_http_requests_in_flight")).toMatch(/ 0$/)
  })
  it("with metrics off the API answers identically and nothing is attached", async () => {
    const on = await boot(true)
    const off = await boot(false)
    expect(off.runtime.http).toBeUndefined()
    const view = async (b: Awaited<ReturnType<typeof boot>>) => {
      const created = await b.create("request-0000000001")
      const replay = await b.create("request-0000000001")
      const bad = await b.create(null)
      const health = await fetch(`${b.base}/healthz`)
      const ready = await fetch(`${b.base}/readyz`)
      return [
        created.status,
        replay.status,
        bad.status,
        await bad.text(),
        health.status,
        await health.text(),
        ready.status,
        await ready.text(),
      ]
    }
    expect(await view(on)).toEqual(await view(off))
  })
})
