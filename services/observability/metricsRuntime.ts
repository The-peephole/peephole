import { readMetricsConfig, METRICS_BIND_HOST } from "./metricsConfig"
import {
  WORKER_METRIC_DEFINITIONS,
  safeVersionLabel,
  selfMetricDefinitions,
} from "./metricsCatalogue"
import { combineSnapshots, createMetricsRegistry } from "./metricsRegistry"
import { createMetricsRenderer } from "./metricsRenderer"
import {
  createMetricsServer,
  safeErrorCode,
  type MetricsServer,
  type MetricsServerOptions,
} from "./metricsServer"
import type { RenderResult } from "./prometheusFormat"
import { workerSnapshotToMetrics } from "./workerMetricsAdapter"
import type { WorkerMetrics } from "../preview-worker/workerMetrics"

/**
 * Production composition of the metrics endpoint (M2).
 *
 * Failure isolation (docs/METRICS_DESIGN.md section 9), the verdict this
 * module implements and the tests prove:
 *
 * | Situation                         | Effect on the product                       |
 * | --------------------------------- | ------------------------------------------- |
 * | feature off (default)             | nothing is created: no listener, no timer   |
 * | bad flag or port, port conflict   | metrics stay off, one fixed log line        |
 * | listener cannot bind (any error)  | metrics stay off, one fixed log line        |
 * | render fails or throws            | that scrape gets 500; nothing else changes  |
 * | worker snapshot is garbage        | affected families are unknown, still 200    |
 * | listener error while running      | one fixed log line (once); the listener is neither closed nor restarted; the product continues |
 * | shutdown                          | the listener is closed, bounded, never throws |
 *
 * `start()` and `stop()` never throw and never reject. `start()` is bounded
 * (`startTimeoutMs`); a `stop()` during a pending start, or a listen callback
 * that arrives after stop or timeout, leaves no listener behind. The scrape path reads
 * memory only: no database, no file system, no network.
 */

export interface MetricsRuntime {
  readonly enabled: boolean
  readonly listening: boolean
  start(): Promise<void>
  stop(): Promise<void>
}

export interface MetricsRuntimeOptions {
  readonly env: NodeJS.ProcessEnv
  /** Ports of the other listeners (API, artifact host, TLS ask). */
  readonly otherPorts: readonly number[]
  readonly workerMetrics: Pick<WorkerMetrics, "snapshot">
  /** Called only when metrics are enabled and configured: a disabled runtime reads nothing. */
  readonly version: () => unknown
  /** Receives fixed lines only (never an environment value, a path or an error message). */
  readonly log: (line: string) => void
  readonly serverOptions?: Partial<
    Pick<MetricsServerOptions, "limits" | "createServer">
  >
}

const INERT: MetricsRuntime = Object.freeze({
  enabled: false,
  listening: false,
  start: () => Promise.resolve(),
  stop: () => Promise.resolve(),
})

export function composeMetricsRuntime(
  options: MetricsRuntimeOptions,
): MetricsRuntime {
  const log = (line: string): void => {
    try {
      options.log(line)
    } catch {
      // logging must never affect the product
    }
  }
  try {
    const config = readMetricsConfig(options.env, options.otherPorts)
    if (!config.enabled) {
      if (config.problem !== undefined)
        log(`[peephole] metrics disabled (reason=${config.problem})`)
      return INERT
    }

    const version = safeVersionLabel(options.version())
    const own = selfMetricDefinitions(version)
    const registry = createMetricsRegistry(own)
    registry.set("peephole_build_info", { version }, 1)
    const renderer = createMetricsRenderer([
      ...own,
      ...WORKER_METRIC_DEFINITIONS,
    ])

    const render = (): RenderResult => {
      try {
        const worker = workerSnapshotToMetrics(options.workerMetrics.snapshot())
        const joined = combineSnapshots(registry.snapshot(), worker)
        if (!joined.ok) return { ok: false, reason: "INVALID_SNAPSHOT" }
        return renderer.render(joined.snapshot)
      } catch {
        return { ok: false, reason: "INTERNAL" }
      }
    }

    let reportedRuntimeError = false
    const server: MetricsServer = createMetricsServer({
      port: config.port,
      render,
      onScrape: (outcome) => {
        if (outcome === "ok") registry.inc("peephole_metrics_scrapes_total")
        else registry.inc("peephole_metrics_scrape_errors_total")
        if (outcome === "render_failed")
          registry.inc("peephole_metrics_render_rejected_total")
      },
      onError: (code) => {
        // one line per process: a failing listener must not flood the log
        if (reportedRuntimeError) return
        reportedRuntimeError = true
        log(
          `[peephole] metrics listener error (code=${safeErrorCode({ code })})`,
        )
      },
      ...options.serverOptions,
    })

    return {
      enabled: true,
      get listening() {
        return server.listening
      },
      async start() {
        try {
          const { port } = await server.start()
          log(
            `[peephole] metrics listening on http://${METRICS_BIND_HOST}:${String(port)}/metrics (loopback only)`,
          )
        } catch (error) {
          log(
            `[peephole] metrics listener not started (code=${safeErrorCode(error)})`,
          )
        }
      },
      async stop() {
        try {
          await server.stop()
        } catch {
          // shutdown must never be blocked or failed by metrics
        }
      },
    }
  } catch {
    log("[peephole] metrics disabled (reason=INTERNAL)")
    return INERT
  }
}
