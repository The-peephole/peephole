import { monitorEventLoopDelay } from "node:perf_hooks"

import type { WorkerLoopState } from "../shared/workerActivity"
import type { CollectorDefinition, GaugeValue } from "./collector"
import { HOST } from "./hostMetrics"
import {
  EVENT_LOOP_QUANTILES,
  PROCESS,
  QUEUE_FAMILIES,
  WORKER_LOOP_STATES,
  type QueueFamily,
} from "./collectorMetrics"

/**
 * The `process` collector (docs/METRICS_DESIGN.md 6.6, 6.1): this process's
 * memory, uptime, event-loop delay over the last window, and the states of its
 * worker loops. Everything is a synchronous in-memory read: no I/O, no
 * database, no file system, no network. The values are per-process facts and
 * are never summed across processes (section 5).
 */

export interface WorkerLoopSource {
  readonly state: WorkerLoopState
}

export interface EventLoopWindow {
  /** Seconds, or undefined when the window saw no sample (then the values are unknown). */
  read():
    | { readonly p50: number; readonly p99: number; readonly max: number }
    | undefined
  /** Starts a new window. */
  reset(): void
  enable(): void
  disable(): void
}

export interface ProcessSources {
  readonly rssBytes: () => number
  readonly heapUsedBytes: () => number
  readonly uptimeSeconds: () => number
  readonly eventLoop: EventLoopWindow
  /** Seconds since the last maintenance tick finished (a read of the heartbeat); absent: unknown. */
  readonly maintenanceAgeSeconds?: () => number
  readonly loops: Readonly<
    Partial<Record<QueueFamily, readonly WorkerLoopSource[]>>
  >
}

export interface ProcessFacts {
  readonly rss: number
  readonly heap: number
  readonly uptime: number
  readonly eventLoop:
    | { readonly p50: number; readonly p99: number; readonly max: number }
    | undefined
  readonly maintenanceAge: number | undefined
  readonly loops: Readonly<
    Partial<Record<QueueFamily, Readonly<Record<WorkerLoopState, number>>>>
  >
}

export function readProcessFacts(sources: ProcessSources): ProcessFacts {
  const loops: Partial<Record<QueueFamily, Record<WorkerLoopState, number>>> =
    {}
  for (const family of QUEUE_FAMILIES) {
    const trackers = sources.loops[family]
    // a family this process did not construct stays unknown, it is not "zero loops"
    if (trackers === undefined || trackers.length === 0) continue
    const counts: Record<WorkerLoopState, number> = {
      starting: 0,
      idle: 0,
      busy: 0,
      draining: 0,
      stopped: 0,
    }
    for (const tracker of trackers) counts[tracker.state] += 1
    loops[family] = counts
  }
  const eventLoop = sources.eventLoop.read()
  sources.eventLoop.reset()
  return {
    rss: sources.rssBytes(),
    heap: sources.heapUsedBytes(),
    uptime: sources.uptimeSeconds(),
    eventLoop,
    maintenanceAge: sources.maintenanceAgeSeconds?.(),
    loops,
  }
}

export function processGauges(facts: ProcessFacts): GaugeValue[] {
  const out: GaugeValue[] = [
    { name: PROCESS.rss, value: facts.rss },
    { name: PROCESS.heap, value: facts.heap },
    { name: PROCESS.uptime, value: facts.uptime },
  ]
  if (facts.eventLoop) {
    out.push(
      {
        name: PROCESS.eventLoop,
        labels: { quantile: "0.5" },
        value: facts.eventLoop.p50,
      },
      {
        name: PROCESS.eventLoop,
        labels: { quantile: "0.99" },
        value: facts.eventLoop.p99,
      },
      {
        name: PROCESS.eventLoop,
        labels: { quantile: "max" },
        value: facts.eventLoop.max,
      },
    )
  }
  if (facts.maintenanceAge !== undefined)
    out.push({ name: HOST.maintenanceTickAge, value: facts.maintenanceAge })
  for (const family of QUEUE_FAMILIES) {
    const counts = facts.loops[family]
    if (!counts) continue
    for (const state of WORKER_LOOP_STATES)
      out.push({
        name: PROCESS.workerLoops,
        labels: { family, state },
        value: counts[state],
      })
  }
  return out
}

function ownedSeries(): Array<{
  name: string
  labels?: Record<string, string>
}> {
  const owned: Array<{ name: string; labels?: Record<string, string> }> = [
    { name: PROCESS.rss },
    { name: PROCESS.heap },
    { name: PROCESS.uptime },
    { name: HOST.maintenanceTickAge },
  ]
  for (const quantile of EVENT_LOOP_QUANTILES)
    owned.push({ name: PROCESS.eventLoop, labels: { quantile } })
  for (const family of QUEUE_FAMILIES)
    for (const state of WORKER_LOOP_STATES)
      owned.push({ name: PROCESS.workerLoops, labels: { family, state } })
  return owned
}

export function createProcessCollector(
  sources: ProcessSources,
  timing: { intervalMs?: number; timeoutMs?: number } = {},
): CollectorDefinition<ProcessFacts> {
  return {
    name: "process",
    intervalMs: timing.intervalMs ?? 15_000,
    timeoutMs: timing.timeoutMs ?? 5_000,
    collect: () => readProcessFacts(sources),
    toGauges: processGauges,
    owned: ownedSeries(),
  }
}

/** The real sources: Node's own counters and an event-loop delay histogram that exists only while enabled. */
export function nodeProcessSources(
  loops: ProcessSources["loops"],
  maintenanceAgeSeconds?: () => number,
): ProcessSources {
  // Node records the whole interval between two samples, so every value includes
  // the sampling resolution; the lag is that value minus the resolution (never below 0)
  const resolutionMs = 20
  const histogram = monitorEventLoopDelay({ resolution: resolutionMs })
  const lagSeconds = (nanoseconds: number): number =>
    Math.max(0, nanoseconds / 1e9 - resolutionMs / 1000)
  return {
    rssBytes: () => process.memoryUsage.rss(),
    heapUsedBytes: () => process.memoryUsage().heapUsed,
    uptimeSeconds: () => process.uptime(),
    loops,
    maintenanceAgeSeconds,
    eventLoop: {
      read() {
        if (histogram.count === 0) return undefined
        return {
          p50: lagSeconds(histogram.percentile(50)),
          p99: lagSeconds(histogram.percentile(99)),
          max: lagSeconds(histogram.max),
        }
      },
      reset: () => histogram.reset(),
      enable: () => void histogram.enable(),
      disable: () => void histogram.disable(),
    },
  }
}
