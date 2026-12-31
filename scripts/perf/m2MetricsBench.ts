/**
 * M2 cost measurement of the metrics endpoint (docs/METRICS_M2_MEASUREMENTS.md).
 *
 * Portable: no sandbox, no database, no network beyond loopback, no product
 * server. It measures the metrics modules themselves and a synthetic
 * "API-like" loopback server standing in for the product's event loop.
 *
 *   node --expose-gc --import tsx scripts/perf/m2MetricsBench.ts [--out raw.json] [--quick]
 *
 * It writes the raw samples as JSON. Aggregation (median, percentiles, spread)
 * is computed from those samples and printed; nothing here claims the absence
 * of a leak or of an effect: it reports what was observed and its noise.
 */
import { createServer, request as httpRequest, Agent } from "node:http"
import os from "node:os"
import { monitorEventLoopDelay, performance } from "node:perf_hooks"
import { writeFileSync } from "node:fs"

import {
  WORKER_METRIC_DEFINITIONS,
  selfMetricDefinitions,
} from "../../services/observability/metricsCatalogue"
import { createMetricsRegistry } from "../../services/observability/metricsRegistry"
import { composeMetricsRuntime } from "../../services/observability/metricsRuntime"
import { workerSnapshotToMetrics } from "../../services/observability/workerMetricsAdapter"
import { combineSnapshots } from "../../services/observability/metricsRegistry"
import { createMetricsRenderer } from "../../services/observability/metricsRenderer"
import { renderPrometheus } from "../../services/observability/prometheusFormat"
import { WORKER_LOG_SCHEMA } from "../../services/preview-worker/workerLog"
import {
  createWorkerMetrics,
  type WorkerMetricsSnapshot,
} from "../../services/preview-worker/workerMetrics"

const quick = process.argv.includes("--quick")
const outIndex = process.argv.indexOf("--out")
const outFile = outIndex >= 0 ? process.argv[outIndex + 1] : undefined
const gc = (globalThis as { gc?: () => void }).gc

const P = quick
  ? {
      regWarm: 50,
      regN: 300,
      renderWarm: 100,
      renderN: 500,
      httpWarm: 100,
      httpN: 800,
      memRepeats: 2,
      memChunk: 1000,
      memChunks: 3,
      onoffBlocks: 2,
      onoffWarmMs: 300,
      onoffMs: 1500,
      allocRepeats: 10,
    }
  : {
      regWarm: 200,
      regN: 2000,
      renderWarm: 500,
      renderN: 3000,
      httpWarm: 300,
      httpN: 3000,
      memRepeats: 3,
      memChunk: 2000,
      memChunks: 8,
      onoffBlocks: 5,
      onoffWarmMs: 500,
      onoffMs: 6000,
      allocRepeats: 30,
    }

// ---------------------------------------------------------------- statistics
function sorted(values: readonly number[]): number[] {
  return [...values].sort((a, b) => a - b)
}
function percentile(values: readonly number[], p: number): number {
  const s = sorted(values)
  if (s.length === 0) return Number.NaN
  const rank = Math.min(s.length, Math.max(1, Math.ceil((p / 100) * s.length)))
  return s[rank - 1] as number
}
function summary(values: readonly number[]) {
  const n = values.length
  const mean = values.reduce((a, b) => a + b, 0) / Math.max(1, n)
  return {
    n,
    min: percentile(values, 0.0001),
    p50: percentile(values, 50),
    p95: percentile(values, 95),
    p99: percentile(values, 99),
    max: percentile(values, 100),
    mean,
  }
}
const round = (value: number, digits = 3) => Number(value.toFixed(digits))
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function event(fields: Record<string, unknown>) {
  return { schema: WORKER_LOG_SCHEMA, correlationId: "job-1", ...fields }
}

function busyWorkerMetrics() {
  const metrics = createWorkerMetrics()
  for (let i = 0; i < 200; i += 1) {
    metrics.record(
      event({ event: "job_started", queueWaitMs: i * 7, queueWaitKnown: true }),
    )
    metrics.record(
      event({
        event: "phase_finished",
        phase: "install",
        outcome: "ok",
        durationMs: 800 + i * 50,
      }),
    )
    metrics.record(
      event({
        event: "phase_finished",
        phase: "build",
        outcome: "ok",
        durationMs: 300 + i * 20,
      }),
    )
    metrics.record(event({ event: "job_completed", durationMs: 1000 + i }))
    metrics.record(
      event({
        event: "lease_finished",
        leaseOutcome: "acknowledged",
        durationMs: 3000 + i * 10,
      }),
    )
  }
  return metrics
}

function extremeSnapshot(): WorkerMetricsSnapshot {
  const snapshot = JSON.parse(
    JSON.stringify(createWorkerMetrics().snapshot()),
  ) as WorkerMetricsSnapshot
  const counters = snapshot.counters as unknown as Record<
    string,
    number | Record<string, number>
  >
  for (const key of Object.keys(counters)) {
    const group = counters[key]
    if (typeof group === "number") counters[key] = Number.MAX_SAFE_INTEGER
    else if (group)
      for (const inner of Object.keys(group))
        group[inner] = Number.MAX_SAFE_INTEGER
  }
  const fill = (h: WorkerMetricsSnapshot["histograms"]["queue_wait_ms"]) => {
    h.bucketCounts = h.bucketCounts.map(() => 500_000_000_000)
    h.count = h.bucketCounts.reduce((a, b) => a + b, 0)
    h.sumMs = Number.MAX_VALUE
  }
  for (const h of Object.values(snapshot.histograms.phase_duration_ms)) fill(h)
  fill(snapshot.histograms.sandbox_allocation_ms)
  fill(snapshot.histograms.queue_wait_ms)
  fill(snapshot.histograms.lease_duration_ms)
  return snapshot
}

// ------------------------------------------------------------------ sections
function timeEach(warm: number, n: number, action: () => unknown): number[] {
  for (let i = 0; i < warm; i += 1) action()
  const samples: number[] = []
  for (let i = 0; i < n; i += 1) {
    const start = process.hrtime.bigint()
    action()
    samples.push(Number(process.hrtime.bigint() - start) / 1000) // microseconds
  }
  return samples
}

function registryCreation() {
  // production: the registry holds only the module's own series (4); the worker series come from the aggregator snapshot
  const own = selfMetricDefinitions("0.3.1")
  const definitions = [...own, ...WORKER_METRIC_DEFINITIONS]
  const timeUs = timeEach(P.regWarm, P.regN, () => createMetricsRegistry(own))
  // for reference: a registry (and a trusted renderer) over the whole catalogue
  const fullCatalogueTimeUs = timeEach(P.regWarm, P.regN, () =>
    createMetricsRegistry(definitions),
  )
  const rendererTimeUs = timeEach(P.regWarm, P.regN, () =>
    createMetricsRenderer(definitions),
  )
  // retained size: keep many registries alive and compare the heap after a forced collection
  const retainedBytes: number[] = []
  for (let repeat = 0; repeat < 7; repeat += 1) {
    gc?.()
    const before = process.memoryUsage().heapUsed
    const keep = Array.from({ length: 500 }, () => createMetricsRegistry(own))
    gc?.()
    const after = process.memoryUsage().heapUsed
    retainedBytes.push((after - before) / keep.length)
    keep.length = 0
  }
  return {
    timeUs,
    fullCatalogueTimeUs,
    rendererTimeUs,
    retainedBytesPerRegistry: retainedBytes,
  }
}

function renders() {
  const definitions = [
    ...selfMetricDefinitions("0.3.1"),
    ...WORKER_METRIC_DEFINITIONS,
  ]
  const own = selfMetricDefinitions("0.3.1")
  const registry = createMetricsRegistry(own)
  registry.set("peephole_build_info", { version: "0.3.1" }, 1)
  const renderer = createMetricsRenderer(definitions)
  const out: Record<string, unknown> = {}
  for (const [label, snapshot] of [
    ["idle", createWorkerMetrics().snapshot()],
    ["active", busyWorkerMetrics().snapshot()],
    ["extreme", extremeSnapshot()],
  ] as const) {
    const adapted = workerSnapshotToMetrics(snapshot)
    const joined = combineSnapshots(registry.snapshot(), adapted)
    if (!joined.ok) throw new Error("combine failed")
    const pipeline = () => {
      const adaptedNow = workerSnapshotToMetrics(snapshot)
      const joinedNow = combineSnapshots(registry.snapshot(), adaptedNow)
      if (!joinedNow.ok) throw new Error("combine failed")
      return renderer.render(joinedNow.snapshot)
    }
    const first = pipeline()
    if (!first.ok) throw new Error(`render failed: ${first.reason}`)
    // approximate allocation per full pipeline: heap growth over a few calls with no collection in between (a lower bound if a scavenge happens)
    const allocations: number[] = []
    for (let repeat = 0; repeat < P.allocRepeats; repeat += 1) {
      gc?.()
      const before = process.memoryUsage().heapUsed
      for (let i = 0; i < 10; i += 1) pipeline()
      allocations.push((process.memoryUsage().heapUsed - before) / 10)
    }
    out[label] = {
      bytes: first.bytes,
      series: first.series,
      adapterUs: timeEach(P.renderWarm, P.renderN, () =>
        workerSnapshotToMetrics(snapshot),
      ),
      formatOnlyUs: timeEach(P.renderWarm, P.renderN, () =>
        renderPrometheus(joined.snapshot),
      ),
      trustedRenderUs: timeEach(P.renderWarm, P.renderN, () =>
        renderer.render(joined.snapshot),
      ),
      pipelineUs: timeEach(P.renderWarm, P.renderN, pipeline),
      approxAllocatedBytesPerPipeline: allocations,
    }
  }
  return out
}

function get(
  port: number,
  path: string,
  agent: Agent | false,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const start = performance.now()
    const request = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path,
        agent,
        headers: { host: `127.0.0.1:${String(port)}` },
      },
      (response) => {
        response.resume()
        response.on("end", () => resolve(performance.now() - start))
      },
    )
    request.on("error", reject)
    request.end()
  })
}

async function startRuntime(metrics: ReturnType<typeof createWorkerMetrics>) {
  const port = 20000 + Math.floor(Math.random() * 30000)
  const runtime = composeMetricsRuntime({
    env: {
      PEEPHOLE_METRICS: "1",
      PEEPHOLE_METRICS_PORT: String(port),
    } as NodeJS.ProcessEnv,
    otherPorts: [],
    workerMetrics: metrics,
    version: () => "0.3.1",
    log: () => undefined,
  })
  await runtime.start()
  if (!runtime.listening) throw new Error("bench listener did not start")
  return { runtime, port }
}

async function scrapeLatencyAndMemory() {
  const metrics = busyWorkerMetrics()
  const { runtime, port } = await startRuntime(metrics)
  for (let i = 0; i < P.httpWarm; i += 1) await get(port, "/metrics", false)
  const latenciesMs: number[] = []
  for (let i = 0; i < P.httpN; i += 1)
    latenciesMs.push(await get(port, "/metrics", false))
  // memory: heap after a forced collection at checkpoints during many scrapes, repeated
  const runs: Array<{
    checkpoints: Array<{ scrapes: number; heapUsed: number; rss: number }>
  }> = []
  for (let repeat = 0; repeat < P.memRepeats; repeat += 1) {
    const checkpoints: Array<{
      scrapes: number
      heapUsed: number
      rss: number
    }> = []
    gc?.()
    let done = 0
    const mark = () => {
      gc?.()
      const usage = process.memoryUsage()
      checkpoints.push({
        scrapes: done,
        heapUsed: usage.heapUsed,
        rss: usage.rss,
      })
    }
    mark()
    for (let chunk = 0; chunk < P.memChunks; chunk += 1) {
      for (let i = 0; i < P.memChunk; i += 1) {
        await get(port, "/metrics", false)
        done += 1
      }
      mark()
    }
    runs.push({ checkpoints })
  }
  await runtime.stop()
  return { latenciesMs, memoryRuns: runs }
}

async function onOffComparison() {
  type Condition = "off" | "on_1hz" | "on_20hz"
  const conditions: Condition[] = ["off", "on_1hz", "on_20hz"]
  const results: Array<{
    condition: Condition
    block: number
    requests: number
    apiLatencyMs: ReturnType<typeof summary>
    loopDelayMs: { p50: number; p99: number; max: number; mean: number }
    scrapes: number
  }> = []
  const api = createServer((_request, response) => {
    response.writeHead(200, {
      "content-type": "application/json",
      "content-length": "11",
    })
    response.end('{"ok":true}')
  })
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve))
  const apiPort = (api.address() as { port: number }).port
  const apiAgent = new Agent({ keepAlive: true, maxSockets: 4 })

  for (let block = 0; block < P.onoffBlocks; block += 1) {
    // rotate the order so no condition always runs first or last
    const order = conditions.map(
      (_, i) => conditions[(i + block) % conditions.length] as Condition,
    )
    for (const condition of order) {
      gc?.()
      const metrics = busyWorkerMetrics()
      const started =
        condition === "off" ? undefined : await startRuntime(metrics)
      let scrapes = 0
      let scraping = true
      const rate = condition === "on_20hz" ? 20 : 1
      const scraper = started
        ? (async () => {
            while (scraping) {
              await get(started.port, "/metrics", false).catch(() => undefined)
              scrapes += 1
              await sleep(1000 / rate)
            }
          })()
        : Promise.resolve()
      const latencies: number[] = []
      let measuring = false
      const histogram = monitorEventLoopDelay({ resolution: 10 })
      const endAt = performance.now() + P.onoffWarmMs + P.onoffMs
      const warmEnd = performance.now() + P.onoffWarmMs
      const worker = async () => {
        while (performance.now() < endAt) {
          const latency = await get(apiPort, "/healthz", apiAgent)
          if (measuring) latencies.push(latency)
        }
      }
      const workers = Array.from({ length: 4 }, () => worker())
      await sleep(Math.max(0, warmEnd - performance.now()))
      measuring = true
      histogram.enable()
      await Promise.all(workers)
      histogram.disable()
      scraping = false
      await scraper
      await started?.runtime.stop()
      results.push({
        condition,
        block,
        requests: latencies.length,
        apiLatencyMs: summary(latencies),
        loopDelayMs: {
          p50: histogram.percentile(50) / 1e6,
          p99: histogram.percentile(99) / 1e6,
          max: histogram.max / 1e6,
          mean: histogram.mean / 1e6,
        },
        scrapes,
      })
    }
  }
  apiAgent.destroy()
  await new Promise<void>((resolve) => api.close(() => resolve()))
  return results
}

// ---------------------------------------------------------------------- main
function slopeBytesPerThousand(
  checkpoints: Array<{ scrapes: number; heapUsed: number }>,
): number {
  const n = checkpoints.length
  const xs = checkpoints.map((c) => c.scrapes / 1000)
  const ys = checkpoints.map((c) => c.heapUsed)
  const mx = xs.reduce((a, b) => a + b, 0) / n
  const my = ys.reduce((a, b) => a + b, 0) / n
  const num = xs.reduce((a, x, i) => a + (x - mx) * ((ys[i] as number) - my), 0)
  const den = xs.reduce((a, x) => a + (x - mx) ** 2, 0)
  return den === 0 ? 0 : num / den
}

async function main() {
  if (!gc) console.warn("run with --expose-gc for the memory sections")
  const environment = {
    node: process.version,
    platform: `${process.platform} ${os.release()} ${process.arch}`,
    cpu: `${os.cpus()[0]?.model ?? "?"} x${String(os.cpus().length)}`,
    memoryMiB: Math.round(os.totalmem() / 1048576),
    gcExposed: gc !== undefined,
    parameters: P,
    startedAt: new Date().toISOString(),
    note: "measured on a developer workstation, not a production host; other processes were running",
  }
  console.log("environment", JSON.stringify(environment))
  const t0 = performance.now()
  const registry = registryCreation()
  console.log(
    `registry creation (own series): median ${round(percentile(registry.timeUs, 50))} us, p99 ${round(percentile(registry.timeUs, 99))} us; full catalogue: median ${round(percentile(registry.fullCatalogueTimeUs, 50))} us; trusted renderer: median ${round(percentile(registry.rendererTimeUs, 50))} us; retained per registry ${round(percentile(registry.retainedBytesPerRegistry, 50), 0)} B`,
  )
  const render = renders()
  for (const [label, data] of Object.entries(render)) {
    const d = data as { bytes: number; pipelineUs: number[] }
    console.log(
      `render ${label}: ${String(d.bytes)} bytes, pipeline median ${round(percentile(d.pipelineUs, 50))} us, p99 ${round(percentile(d.pipelineUs, 99))} us`,
    )
  }
  const scrape = await scrapeLatencyAndMemory()
  console.log(
    `scrape latency: median ${round(percentile(scrape.latenciesMs, 50))} ms, p99 ${round(percentile(scrape.latenciesMs, 99))} ms`,
  )
  for (const [i, run] of scrape.memoryRuns.entries())
    console.log(
      `memory run ${String(i + 1)}: heap after GC ${(run.checkpoints[0]?.heapUsed ?? 0) / 1e6} -> ${(run.checkpoints[run.checkpoints.length - 1]?.heapUsed ?? 0) / 1e6} MB, slope ${round(slopeBytesPerThousand(run.checkpoints), 0)} B per 1000 scrapes`,
    )
  const onoff = await onOffComparison()
  for (const condition of ["off", "on_1hz", "on_20hz"] as const) {
    const rows = onoff.filter((r) => r.condition === condition)
    console.log(
      `${condition}: api p50 ${round(
        percentile(
          rows.map((r) => r.apiLatencyMs.p50),
          50,
        ),
      )} ms, p99 ${round(
        percentile(
          rows.map((r) => r.apiLatencyMs.p99),
          50,
        ),
      )} ms, loop p99 ${round(
        percentile(
          rows.map((r) => r.loopDelayMs.p99),
          50,
        ),
      )} ms (medians over ${String(rows.length)} blocks)`,
    )
  }
  const raw = {
    environment,
    registry,
    render,
    scrape,
    onoff,
    elapsedSeconds: (performance.now() - t0) / 1000,
  }
  if (outFile) writeFileSync(outFile, JSON.stringify(raw))
  console.log(
    `elapsed ${round(raw.elapsedSeconds, 1)} s${outFile ? `, raw data in ${outFile}` : ""}`,
  )
}

void main()
