/**
 * M3 cost measurement of the HTTP/admission instrumentation (docs/METRICS_M3_MEASUREMENTS.md).
 * Portable: loopback only, a synthetic API (stub handler), no sandbox, no database.
 *   node --expose-gc --import tsx scripts/perf/m3HttpBench.ts [--out raw.json] [--quick]
 * Reports what was observed with its spread; it claims neither "no cost" nor "no leak".
 */
import { Agent, request as httpRequest } from "node:http"
import os from "node:os"
import { monitorEventLoopDelay, performance } from "node:perf_hooks"
import { writeFileSync } from "node:fs"

import { createHttpMetrics } from "../../services/observability/httpMetrics"
import { httpMetricDefinitions } from "../../services/observability/metricsCatalogue"
import { createMetricsRegistry } from "../../services/observability/metricsRegistry"
import {
  NodePreviewApiServer,
  type HttpRequestObserver,
} from "../../services/preview-api/nodeHttpServer"

const quick = process.argv.includes("--quick")
const outIndex = process.argv.indexOf("--out")
const outFile = outIndex >= 0 ? process.argv[outIndex + 1] : undefined
const P = quick
  ? { warm: 2_000, reps: 20_000, blocks: 2, warmMs: 300, ms: 1_500 }
  : { warm: 20_000, reps: 200_000, blocks: 6, warmMs: 500, ms: 6_000 }

function percentile(values: readonly number[], p: number): number {
  const s = [...values].sort((a, b) => a - b)
  return s[
    Math.min(s.length, Math.max(1, Math.ceil((p / 100) * s.length))) - 1
  ] as number
}
const round = (n: number, d = 3) => Number(n.toFixed(d))

/** Cost of the observer calls themselves, per request (no HTTP). */
function observerCost() {
  const registry = createMetricsRegistry(httpMetricDefinitions())
  const { http } = createHttpMetrics(registry)
  const info = {
    method: "GET",
    url: "/v1/preview-jobs/0123456789abcdef?x=1",
    status: 200,
    durationSeconds: 0.012,
  }
  const run = (n: number) => {
    const start = process.hrtime.bigint()
    for (let i = 0; i < n; i += 1) {
      http.started()
      http.completed(info)
    }
    return Number(process.hrtime.bigint() - start) / 1000 / n // µs per request
  }
  run(P.warm)
  const samples: number[] = []
  for (let i = 0; i < 20; i += 1) samples.push(run(P.reps / 20))
  return samples
}

function get(port: number, agent: Agent): Promise<number> {
  return new Promise((resolve, reject) => {
    const start = performance.now()
    const req = httpRequest(
      { host: "127.0.0.1", port, path: "/healthz", agent },
      (res) => {
        res.resume()
        res.on("end", () => resolve(performance.now() - start))
      },
    )
    req.on("error", reject)
    req.end()
  })
}

async function abBlocks() {
  type Condition = "off" | "on"
  const rows: Array<{
    condition: Condition
    block: number
    requests: number
    p50: number
    p99: number
    perSecond: number
    loopP99: number
  }> = []
  const gc = (globalThis as { gc?: () => void }).gc
  for (let block = 0; block < P.blocks; block += 1) {
    const order: Condition[] = block % 2 === 0 ? ["off", "on"] : ["on", "off"]
    for (const condition of order) {
      gc?.()
      let observer: HttpRequestObserver | undefined
      if (condition === "on")
        observer = createHttpMetrics(
          createMetricsRegistry(httpMetricDefinitions()),
        ).http
      const server = new NodePreviewApiServer({
        handlePreviewRequest: () =>
          Promise.resolve({ status: 200, headers: {}, body: {} }),
        resolveRequester: () => ({ subject: "s", ip: "127.0.0.1" }),
        httpObserver: observer,
      })
      const port = (await server.listen({ port: 0 })).port
      const agent = new Agent({ keepAlive: true, maxSockets: 8 })
      const latencies: number[] = []
      let measuring = false
      const end = performance.now() + P.warmMs + P.ms
      const histogram = monitorEventLoopDelay({ resolution: 10 })
      const worker = async () => {
        while (performance.now() < end) {
          const ms = await get(port, agent)
          if (measuring) latencies.push(ms)
        }
      }
      const workers = Array.from({ length: 8 }, () => worker())
      await new Promise((r) => setTimeout(r, P.warmMs))
      measuring = true
      histogram.enable()
      await Promise.all(workers)
      histogram.disable()
      agent.destroy()
      await server.close()
      rows.push({
        condition,
        block,
        requests: latencies.length,
        p50: percentile(latencies, 50),
        p99: percentile(latencies, 99),
        perSecond: latencies.length / (P.ms / 1000),
        loopP99: histogram.percentile(99) / 1e6,
      })
    }
  }
  return rows
}

async function main() {
  const environment = {
    node: process.version,
    platform: `${process.platform} ${os.release()} ${process.arch}`,
    cpu: `${os.cpus()[0]?.model ?? "?"} x${String(os.cpus().length)}`,
    parameters: P,
    startedAt: new Date().toISOString(),
    note: "developer workstation, other processes running; synthetic stub API, not the product",
  }
  console.log("environment", JSON.stringify(environment))
  const cost = observerCost()
  console.log(
    `observer cost per request (started+completed): median ${round(percentile(cost, 50))} us, p95 ${round(percentile(cost, 95))} us, max ${round(Math.max(...cost))} us`,
  )
  const rows = await abBlocks()
  for (const condition of ["off", "on"] as const) {
    const mine = rows.filter((r) => r.condition === condition)
    const med = (key: "p50" | "p99" | "perSecond" | "loopP99") =>
      round(
        percentile(
          mine.map((r) => r[key]),
          50,
        ),
      )
    console.log(
      `${condition}: req/s ${med("perSecond")}, latency p50 ${med("p50")} ms, p99 ${med("p99")} ms, loop p99 ${med("loopP99")} ms (median of ${String(mine.length)} blocks)`,
    )
  }
  if (outFile)
    writeFileSync(outFile, JSON.stringify({ environment, cost, rows }))
}
void main()
