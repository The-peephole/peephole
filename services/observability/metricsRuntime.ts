import {
  createCollectorRunner,
  eraseCollector,
  type CollectorDefinition,
  type CollectorRunner,
  type CollectorRunnerOptions,
} from "./collector"
import { collectorMetricDefinitions } from "./collectorMetrics"
import {
  createProcessCollector,
  nodeProcessSources,
  type ProcessSources,
} from "./processCollector"
import { createReadinessMirror, type ReadinessSource } from "./readinessMirror"
import {
  createSharedStateCollector,
  type SharedStateReader,
} from "./sharedStateCollector"
import {
  createHostNetworkCollector,
  createHostSandboxCollector,
  type HostNetworkSource,
  type HostSandboxSources,
} from "./hostCollectors"
import { createHostObservers, hostMetricDefinitions } from "./hostMetrics"
import {
  createPreviewLatencyObserver,
  previewLatencyMetricDefinitions,
} from "./previewLatencyMetrics"
import type { PreviewLatencyObserver } from "../preview-api/ports"
import type { MaintenanceObserver } from "../shared/maintenanceObserver"
import type { SandboxAdmissionObserver } from "../preview-worker/gvisor/gvisorSandboxProvisioner"
import { createHttpMetrics } from "./httpMetrics"
import { readMetricsConfig, METRICS_BIND_HOST } from "./metricsConfig"
import type { HttpRequestObserver } from "../preview-api/nodeHttpServer"
import type { PreviewAdmissionObserver } from "../preview-api/http"
import {
  WORKER_METRIC_DEFINITIONS,
  httpMetricDefinitions,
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
import type { AdmissionObserver } from "../preview-worker/resourceAdmission"
import {
  createResourceAdmissionObserver,
  resourceAdmissionMetricDefinitions,
} from "./resourceAdmissionMetrics"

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
  readonly resourceAdmission: AdmissionObserver | undefined
  /** Observers for the preview API (M3); undefined when metrics are off, so nothing is attached. */
  readonly http: HttpRequestObserver | undefined
  readonly admission: PreviewAdmissionObserver | undefined
  /** Observers for the host (M5): sandbox admission and the maintenance tick; undefined when metrics are off. */
  readonly sandbox: SandboxAdmissionObserver | undefined
  readonly maintenance: MaintenanceObserver | undefined
  /** End-to-end preview latency (M6); undefined when metrics are off. */
  readonly preview: PreviewLatencyObserver | undefined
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
  /**
   * Background collectors (M4). Absent or empty: none run. They start only
   * after the listener is up, and never exist when metrics are off.
   */
  readonly collectors?: {
    /** The product pool, read through short READ ONLY transactions by the `shared_db` collector. */
    readonly database?: SharedStateReader
    /** Whether queue Singleflight is on (only changes what shared_queue_blocked_same_key reports). */
    readonly singleflight?: boolean
    /** `ReadinessProbe.snapshot()` only: the mirror never runs a check. */
    readonly readiness?: ReadinessSource
    readonly workerLoops?: ProcessSources["loops"]
    /** M5 host collectors: read-only views of the objects the product already owns. */
    readonly host?: {
      readonly sandbox?: HostSandboxSources
      readonly network?: HostNetworkSource
      /** Seconds since the last maintenance tick finished (read of the heartbeat). */
      readonly maintenanceAgeSeconds?: () => number
    }
    readonly intervalMs?: number
    /** Tests: replace the real process sources or the runner clocks. */
    readonly processSources?: ProcessSources
    readonly runner?: Partial<
      Pick<
        CollectorRunnerOptions,
        "now" | "wallNow" | "staleFactor" | "stopWaitMs" | "initialDelayMs"
      >
    >
    readonly timeoutMs?: number
  }
  readonly serverOptions?: Partial<
    Pick<MetricsServerOptions, "limits" | "createServer">
  >
}

const INERT: MetricsRuntime = Object.freeze({
  resourceAdmission: undefined,
  http: undefined,
  admission: undefined,
  sandbox: undefined,
  maintenance: undefined,
  preview: undefined,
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
    const own = [
      ...selfMetricDefinitions(version),
      ...httpMetricDefinitions(),
      ...collectorMetricDefinitions(),
      ...hostMetricDefinitions(),
      ...previewLatencyMetricDefinitions(),
      ...resourceAdmissionMetricDefinitions(),
    ]
    const registry = createMetricsRegistry(own)
    registry.set("peephole_build_info", { version }, 1)
    const httpMetrics = createHttpMetrics(registry)
    const hostObservers = createHostObservers(registry)
    const renderer = createMetricsRenderer([
      ...own,
      ...WORKER_METRIC_DEFINITIONS,
    ])

    let runner: CollectorRunner | undefined
    let processSources: ProcessSources | undefined
    let stopping = false
    const startCollectors = (): void => {
      const spec = options.collectors
      if (!spec || stopping) return
      const timing = {
        intervalMs: spec.intervalMs,
        timeoutMs: spec.timeoutMs,
      }
      const definitions: CollectorDefinition<unknown>[] = []
      if (spec.database)
        definitions.push(
          eraseCollector(
            createSharedStateCollector(spec.database, timing, {
              singleflight: spec.singleflight,
            }),
          ),
        )
      if (spec.host?.sandbox)
        definitions.push(
          eraseCollector(createHostSandboxCollector(spec.host.sandbox, timing)),
        )
      if (spec.host?.network)
        definitions.push(
          eraseCollector(createHostNetworkCollector(spec.host.network, timing)),
        )
      processSources =
        spec.processSources ??
        nodeProcessSources(
          spec.workerLoops ?? {},
          spec.host?.maintenanceAgeSeconds,
        )
      definitions.push(
        eraseCollector(createProcessCollector(processSources, timing)),
      )
      if (spec.readiness)
        definitions.push(
          eraseCollector(createReadinessMirror(spec.readiness, timing)),
        )
      processSources.eventLoop.enable()
      runner = createCollectorRunner({
        registry,
        collectors: definitions,
        ...spec.runner,
      })
      runner.start()
    }

    const render = (): RenderResult => {
      try {
        // memory only: ages and stale values of the collectors, no I/O
        runner?.freshen()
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
      resourceAdmission: createResourceAdmissionObserver(registry),
      http: httpMetrics.http,
      admission: httpMetrics.admission,
      sandbox: hostObservers.sandbox,
      maintenance: hostObservers.maintenance,
      preview: createPreviewLatencyObserver(registry),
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
          // collectors only run for a listener that is actually up
          if (server.listening) {
            try {
              startCollectors()
            } catch {
              log("[peephole] metrics collectors not started")
            }
          }
        } catch (error) {
          log(
            `[peephole] metrics listener not started (code=${safeErrorCode(error)})`,
          )
        }
      },
      async stop() {
        const firstStop = !stopping
        stopping = true
        try {
          if (firstStop) {
            await runner?.stop()
            processSources?.eventLoop.disable()
          }
        } catch {
          // a collector can never block or fail shutdown
        }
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
