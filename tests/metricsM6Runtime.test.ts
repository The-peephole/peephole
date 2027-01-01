import { afterEach, describe, expect, it } from "vitest"

import { composeMetricsRuntime } from "../services/observability/metricsRuntime"
import type { MetricsRuntime } from "../services/observability/metricsRuntime"
import { WORKER_LOG_SCHEMA } from "../services/preview-worker/workerLog"
import { createWorkerMetrics } from "../services/preview-worker/workerMetrics"
import { parseExposition } from "./support/prometheusTextParser"
import { freeLoopbackPort } from "./support/serverCrashHarness"

const runtimes: MetricsRuntime[] = []
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((r) => r.stop()))
})
const on = (port: number) =>
  ({
    PEEPHOLE_METRICS: "1",
    PEEPHOLE_METRICS_PORT: String(port),
  }) as NodeJS.ProcessEnv
const scrape = async (port: number) =>
  (await fetch(`http://127.0.0.1:${String(port)}/metrics`)).text()
const line = (text: string, series: string) =>
  text.split("\n").find((l) => l.startsWith(`${series} `))

describe("M6 series through the metrics runtime", () => {
  it("off: no preview observer exists and nothing is created", () => {
    const runtime = composeMetricsRuntime({
      env: {},
      otherPorts: [],
      workerMetrics: createWorkerMetrics(),
      version: () => "0.3.1",
      log: () => undefined,
    })
    expect(runtime.enabled).toBe(false)
    expect(runtime.preview).toBeUndefined()
  })

  it("on: the worker aggregator's job duration and recovery series and the end-to-end histogram appear in one strict exposition, in seconds", async () => {
    const port = await freeLoopbackPort()
    const worker = createWorkerMetrics()
    const ev = (event: string, extra: Record<string, unknown> = {}) =>
      worker.record({
        schema: WORKER_LOG_SCHEMA,
        event,
        correlationId: "job-1",
        ...extra,
      })
    ev("job_completed", { durationMs: 2000 })
    ev("job_failed", { errorCode: "BUILD_FAILED", durationMs: 500 })
    ev("lease_acquired", { attempt: 2, recovered: true, abandon: false })
    const runtime = composeMetricsRuntime({
      env: on(port),
      otherPorts: [],
      workerMetrics: worker,
      version: () => "0.3.1",
      log: () => undefined,
    })
    runtimes.push(runtime)
    await runtime.start()
    runtime.preview?.record("ready_hit", 30)
    runtime.preview?.record("ready_miss", 4000)
    runtime.preview?.record("failed", 61_000)
    runtime.preview?.record("failed") // unknown: not observed
    const text = await scrape(port)
    const families = parseExposition(text)
    expect(families.map((f) => f.name)).toEqual(
      expect.arrayContaining([
        "peephole_worker_job_duration_seconds",
        "peephole_worker_lease_recovered_total",
        "peephole_preview_end_to_end_seconds",
      ]),
    )
    expect(line(text, "peephole_worker_lease_recovered_total")).toBe(
      "peephole_worker_lease_recovered_total 1",
    )
    expect(
      line(text, 'peephole_worker_job_duration_seconds_count{outcome="ok"}'),
    ).toMatch(/ 1$/)
    expect(
      line(text, 'peephole_worker_job_duration_seconds_sum{outcome="ok"}'),
    ).toMatch(/ 2$/)
    expect(
      line(
        text,
        'peephole_worker_job_duration_seconds_count{outcome="failed"}',
      ),
    ).toMatch(/ 1$/)
    expect(
      line(
        text,
        'peephole_preview_end_to_end_seconds_count{result="ready_hit"}',
      ),
    ).toMatch(/ 1$/)
    expect(
      line(
        text,
        'peephole_preview_end_to_end_seconds_count{result="ready_miss"}',
      ),
    ).toMatch(/ 1$/)
    expect(
      line(text, 'peephole_preview_end_to_end_seconds_count{result="failed"}'),
    ).toMatch(/ 1$/) // the unknown one was not counted
    // no job id, cache key or repository ever becomes a label
    expect(text).not.toMatch(/job-1|cache-key|acme/)
    // fixed catalogue: 565 at most, below the cap of 600
    const samples = text
      .split("\n")
      .filter((l) => l !== "" && !l.startsWith("#")).length
    expect(samples).toBeLessThanOrEqual(565)
  })
})
