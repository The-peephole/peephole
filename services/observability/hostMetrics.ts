import type { MetricDefinition, MetricsRegistry } from "./metricsRegistry"
import {
  MAINTENANCE_TASKS,
  type MaintenanceObserver,
  type MaintenanceResult,
  type MaintenanceTask,
} from "../shared/maintenanceObserver"
import type {
  SandboxAdmissionObserver,
  SandboxAdmissionResult,
} from "../preview-worker/gvisor/gvisorSandboxProvisioner"

/**
 * M5 series (docs/METRICS_DESIGN.md 6.5): the host's sandbox disk and network
 * leases (read by background collectors), sandbox admission outcomes and the
 * maintenance tick (recorded by events at places that already exist). Every
 * label value is a literal here; nothing read from the host becomes one.
 */

export const HOST = {
  allocations: "peephole_host_sandbox_allocations",
  reservedOutside: "peephole_host_sandbox_reserved_outside_bytes",
  bundlesFree: "peephole_host_bundles_free_bytes",
  headroom: "peephole_host_disk_admission_headroom",
  networkLeases: "peephole_host_network_leases",
  networkCapacity: "peephole_host_network_pool_capacity",
  admission: "peephole_host_sandbox_admission_total",
  maintenanceRuns: "peephole_maintenance_runs_total",
  maintenanceReaped: "peephole_maintenance_reaped_total",
  maintenanceTickAge: "peephole_maintenance_tick_age_seconds",
} as const

export const SANDBOX_ADMISSION_RESULTS = [
  "admitted",
  "refused_disk",
  "failed",
] as const satisfies readonly SandboxAdmissionResult[]
export const MAINTENANCE_RESULTS = [
  "ok",
  "error",
] as const satisfies readonly MaintenanceResult[]
/**
 * Tasks whose reaper reports what it removed. The network reaper returns
 * nothing, so it has run counts but **no** reaped series (it would read 0 for
 * something that is not measured).
 */
export const MAINTENANCE_REAPED_TASKS = MAINTENANCE_TASKS.filter(
  (task) => task !== "network",
)

/** 22 + 4 + 1 series: see 8.1. */
export function hostMetricDefinitions(): readonly MetricDefinition[] {
  return Object.freeze([
    {
      name: HOST.allocations,
      type: "gauge",
      help: "Owned sandbox disk allocations, read from the bundles root by the host collector.",
    },
    {
      name: HOST.reservedOutside,
      type: "gauge",
      help: "Bytes the live allocations reserve outside their images, the sum admission uses.",
    },
    {
      name: HOST.bundlesFree,
      type: "gauge",
      help: "Bytes available on the filesystem of the sandbox bundles.",
    },
    {
      name: HOST.headroom,
      type: "gauge",
      help: "1 when the admission rule would admit one more job now, 0 when it refuses; omitted when it cannot be decided.",
    },
    {
      name: HOST.networkLeases,
      type: "gauge",
      help: "Owned network leases, read by the host collector under the lease manager rules.",
    },
    {
      name: HOST.networkCapacity,
      type: "gauge",
      help: "Size of the network lease pool.",
    },
    {
      name: HOST.admission,
      type: "counter",
      help: "Sandbox allocations by result: admitted, refused by the host disk rule, or failed.",
      labels: [{ name: "result", values: SANDBOX_ADMISSION_RESULTS }],
    },
    {
      name: HOST.maintenanceRuns,
      type: "counter",
      help: "Finished maintenance task runs by task and result.",
      labels: [
        { name: "task", values: MAINTENANCE_TASKS },
        { name: "result", values: MAINTENANCE_RESULTS },
      ],
    },
    {
      name: HOST.maintenanceReaped,
      type: "counter",
      help: "Items removed by successful maintenance runs, as the reaper reports them, by task.",
      labels: [{ name: "task", values: MAINTENANCE_REAPED_TASKS }],
    },
    {
      name: HOST.maintenanceTickAge,
      type: "gauge",
      help: "Seconds since the last maintenance tick finished, whether it succeeded or not.",
    },
  ])
}

const REAPED = new Set<string>(MAINTENANCE_REAPED_TASKS)

export interface HostObservers {
  readonly sandbox: SandboxAdmissionObserver
  readonly maintenance: MaintenanceObserver
}

/** Observers over a registry created from `hostMetricDefinitions()`; they never throw and do no I/O. */
export function createHostObservers(registry: MetricsRegistry): HostObservers {
  return {
    sandbox: {
      record(result: SandboxAdmissionResult) {
        registry.inc(HOST.admission, { result })
      },
    },
    maintenance: {
      ran(task: MaintenanceTask, result: MaintenanceResult) {
        registry.inc(HOST.maintenanceRuns, { task, result })
      },
      reaped(task: MaintenanceTask, count: number) {
        // a count is added only for tasks that report one; anything else is dropped, not guessed
        if (REAPED.has(task) && count > 0)
          registry.inc(HOST.maintenanceReaped, { task }, count)
      },
    },
  }
}
