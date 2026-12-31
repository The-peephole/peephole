import { describe, expect, it, vi } from "vitest"

import { GitHubApiError } from "../core/github/client"
import { createHttpMetrics } from "../services/observability/httpMetrics"
import { httpMetricDefinitions } from "../services/observability/metricsCatalogue"
import { createMetricsRegistry } from "../services/observability/metricsRegistry"
import { PreviewControlPlane } from "../services/preview-api/controlPlane"
import { FakePreviewRunner } from "../services/preview-api/fakeRunner"
import {
  createPreviewHttpHandler,
  type PreviewAdmissionObserver,
  type PreviewAdmissionOutcome,
  type PreviewHttpRequest,
} from "../services/preview-api/http"
import {
  FixedWindowPreviewQuota,
  HmacPreviewArtifactSigner,
  InMemoryPreviewArtifactCache,
  InMemoryPreviewJobStore,
  InMemoryPreviewQueue,
} from "../services/preview-api/inMemoryAdapters"
import type { PreviewPlanResolver } from "../services/preview-api/ports"
import type { BuildPlan, PreviewRequester } from "../types/preview"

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
const requester: PreviewRequester = { subject: "user-1", ip: "203.0.113.10" }
const body = { repository, contractVersion: "static-v1" }

function setup(
  options: {
    resolve?: PreviewPlanResolver["resolve"]
    perUserRepository?: number
    admission?: PreviewAdmissionObserver
  } = {},
) {
  let sequence = 0
  const queue = new InMemoryPreviewQueue()
  const store = new InMemoryPreviewJobStore()
  const control = new PreviewControlPlane(
    {
      resolve:
        options.resolve ??
        vi.fn<PreviewPlanResolver["resolve"]>().mockResolvedValue(plan),
    },
    store,
    queue,
    new InMemoryPreviewArtifactCache(),
    new HmacPreviewArtifactSigner(
      "peephole.run",
      "test-signing-secret-with-at-least-32-bytes",
    ),
    new FixedWindowPreviewQuota({
      perUserRepository: options.perUserRepository,
    }),
    {
      runnerVersion: "runner-v1",
      createId: () => `job-${String(++sequence).padStart(8, "0")}`,
    },
  )
  const outcomes: PreviewAdmissionOutcome[] = []
  const handler = createPreviewHttpHandler(control, {
    admission: options.admission ?? { record: (o) => void outcomes.push(o) },
  })
  const create = (
    key: string | undefined,
    payload: unknown = body,
    subject = requester,
  ) =>
    handler({
      method: "POST",
      path: "/v1/preview-jobs",
      headers: key === undefined ? {} : { "idempotency-key": key },
      body: payload,
      requester: subject,
    } as PreviewHttpRequest)
  return { control, queue, store, handler, outcomes, create }
}

describe("admission outcomes against the real control flow", () => {
  it("a new build is created_miss (202), the same key again is replay (200, nothing created)", async () => {
    const s = setup()
    const first = await s.create("request-0000000001")
    expect(first.status).toBe(202)
    const again = await s.create("request-0000000001")
    expect(again.status).toBe(200)
    expect(s.outcomes).toEqual(["created_miss", "replay"])
    // two HTTP requests, one job: admission results are not request counts
    expect(s.queue.size).toBe(1)
  })
  it("a cached artifact gives created_hit; a replay of it is a replay, not a second created_hit", async () => {
    const s = setup()
    const created = await s.create("request-0000000001")
    const jobId = (created.body as { job: { id: string } }).job.id
    const runner = new FakePreviewRunner(s.queue, s.control)
    await runner.runNext({ status: "ready", artifactId: "artifact-1" })
    expect(jobId).toBe("job-00000001")
    const hit = await s.create("request-0000000002")
    expect(hit.status).toBe(200)
    expect((hit.body as { job: { cacheStatus: string } }).job.cacheStatus).toBe(
      "hit",
    )
    await s.create("request-0000000002")
    expect(s.outcomes).toEqual(["created_miss", "created_hit", "replay"])
    expect(s.queue.size).toBe(0)
  })
  it.each([
    ["INVALID_REQUEST", () => setup().create(undefined)],
    [
      "INVALID_REQUEST",
      () => setup().create("request-0000000001", { nonsense: true }),
    ],
    ["INVALID_REQUEST", () => setup().create("x")],
  ] as const)(
    "%s for a request that is invalid before or inside admission",
    async (code, run) => {
      const result = await run()
      expect(result.status).toBe(400)
      expect((result.body as { error: { code: string } }).error.code).toBe(code)
    },
  )
  it("each real admission failure is counted once under its own code and changes nothing about the response", async () => {
    const outcomes: Record<string, PreviewAdmissionOutcome[]> = {}
    const run = async (
      label: string,
      s: ReturnType<typeof setup>,
      go: () => Promise<{ status: number; body: unknown }>,
      status: number,
      code: string,
    ) => {
      const response = await go()
      expect(response.status, label).toBe(status)
      expect(
        (response.body as { error: { code: string } }).error.code,
        label,
      ).toBe(code)
      outcomes[label] = s.outcomes
    }
    const a = setup()
    await run(
      "missing_key",
      a,
      () => a.create(undefined),
      400,
      "INVALID_REQUEST",
    )
    const b = setup()
    await run(
      "bad_body",
      b,
      () => b.create("request-0000000001", { x: 1 }),
      400,
      "INVALID_REQUEST",
    )
    const c = setup({ perUserRepository: 1 })
    await c.create("request-0000000001")
    await run(
      "quota",
      c,
      () => c.create("request-0000000002"),
      429,
      "RATE_LIMITED",
    )
    const d = setup({
      resolve: vi.fn<PreviewPlanResolver["resolve"]>().mockResolvedValue(null),
    })
    await run(
      "unsupported",
      d,
      () => d.create("request-0000000001"),
      422,
      "UNSUPPORTED_REPOSITORY",
    )
    const e = setup({
      resolve: vi
        .fn<PreviewPlanResolver["resolve"]>()
        .mockRejectedValue(
          new GitHubApiError("unavailable", "GitHub is unreachable."),
        ),
    })
    await run(
      "upstream",
      e,
      () => e.create("request-0000000001"),
      503,
      "UPSTREAM_UNAVAILABLE",
    )
    const f = setup()
    await f.create("request-0000000001")
    await run(
      "conflict",
      f,
      () =>
        f.create("request-0000000001", {
          ...body,
          repository: { ...repository, repositoryId: 2 },
        }),
      409,
      "CONFLICT",
    )
    const g = setup({
      resolve: vi
        .fn<PreviewPlanResolver["resolve"]>()
        .mockRejectedValue(new Error("secret /var/lib")),
    })
    await run(
      "internal",
      g,
      () => g.create("request-0000000001"),
      500,
      "INTERNAL_ERROR",
    )
    expect(outcomes).toEqual({
      missing_key: ["INVALID_REQUEST"],
      bad_body: ["INVALID_REQUEST"],
      quota: ["created_miss", "RATE_LIMITED"],
      unsupported: ["UNSUPPORTED_REPOSITORY"],
      upstream: ["UPSTREAM_UNAVAILABLE"],
      conflict: ["created_miss", "CONFLICT"],
      internal: ["INTERNAL_ERROR"],
    })
  })
  it("a quota refusal consumes no job and a replay consumes no quota: replay is checked first", async () => {
    const s = setup({ perUserRepository: 1 })
    await s.create("request-0000000001")
    const replay = await s.create("request-0000000001")
    expect(replay.status).toBe(200)
    expect(s.outcomes).toEqual(["created_miss", "replay"])
    expect(s.queue.size).toBe(1)
  })
  it("only the create route reports: reads and cancels are not admission", async () => {
    const s = setup()
    const created = await s.create("request-0000000001")
    const id = (created.body as { job: { id: string } }).job.id
    await s.handler({
      method: "GET",
      path: `/v1/preview-jobs/${id}`,
      headers: {},
      requester,
    } as PreviewHttpRequest)
    await s.handler({
      method: "DELETE",
      path: `/v1/preview-jobs/${id}`,
      headers: {},
      requester,
    } as PreviewHttpRequest)
    await s.handler({
      method: "GET",
      path: "/v1/preview-jobs/missing-0001",
      headers: {},
      requester,
    } as PreviewHttpRequest)
    expect(s.outcomes).toEqual(["created_miss"])
  })
  it("HTTP requests and created jobs are different numbers: N requests, M jobs, results add up", async () => {
    const s = setup()
    for (let i = 0; i < 4; i += 1)
      await s.create(`request-000000000${String(i % 2)}`)
    await s.create(undefined)
    expect(s.outcomes).toEqual([
      "created_miss",
      "created_miss",
      "replay",
      "replay",
      "INVALID_REQUEST",
    ])
    const created = s.outcomes.filter((o) => o.startsWith("created_")).length
    expect(created).toBe(2)
    expect(s.queue.size).toBe(created)
  })
})

describe("recording failures never change the admission result", () => {
  it("a throwing observer leaves success and failure responses identical", async () => {
    const plain = setup()
    const broken = setup({
      admission: {
        record() {
          throw new Error("observer broke")
        },
      },
    })
    const sequence = async (s: ReturnType<typeof setup>) => [
      await s.create("request-0000000001"),
      await s.create("request-0000000001"),
      await s.create(undefined),
      await s.create("request-0000000009", { nope: 1 }),
    ]
    const normalise = (list: Awaited<ReturnType<typeof sequence>>) =>
      list.map((r) =>
        JSON.stringify(
          { status: r.status, body: r.body, headers: r.headers },
          (key, value: unknown) =>
            ["createdAt", "updatedAt", "expiresAt"].includes(key)
              ? "<time>"
              : value,
        ),
      )
    expect(normalise(await sequence(broken))).toEqual(
      normalise(await sequence(plain)),
    )
    expect(broken.queue.size).toBe(plain.queue.size)
  })
  it("without an observer the handler is the one it always was", async () => {
    const control = setup().control
    const handler = createPreviewHttpHandler(control)
    const response = await handler({
      method: "POST",
      path: "/v1/preview-jobs",
      headers: { "idempotency-key": "request-0000000001" },
      body,
      requester,
    } as PreviewHttpRequest)
    expect(response.status).toBe(202)
  })
})

describe("into the registry", () => {
  it("counts each outcome under family static and nothing for an unknown value", async () => {
    const registry = createMetricsRegistry(httpMetricDefinitions())
    const { admission } = createHttpMetrics(registry)
    const s = setup({ admission })
    await s.create("request-0000000001")
    await s.create("request-0000000001")
    await s.create(undefined)
    const family = registry
      .snapshot()
      .families.find((f) => f.name === "peephole_admission_total")
    const value = (result: string) =>
      family?.samples.find(
        (x) => x.labels[0] === "static" && x.labels[1] === result,
      )?.value
    expect(value("created_miss")).toBe(1)
    expect(value("replay")).toBe(1)
    expect(value("INVALID_REQUEST")).toBe(1)
    expect(value("created_hit")).toBe(0)
    expect(value("RATE_LIMITED")).toBe(0)
    expect(registry.rejected().labels).toBe(0)
  })
})
