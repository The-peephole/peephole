import type { CollectorDefinition, GaugeValue } from "./collector"
import { HOST } from "./hostMetrics"
import type { AllocationReservation } from "../preview-worker/gvisor/sandboxDisk"

/**
 * The `host_sandbox` and `host_network` collectors (docs/METRICS_DESIGN.md 6.5).
 * Background, read-only: they ask the objects the product already owns and
 * start nothing (no runsc, no lease, no allocation, no reaper, no delete). The
 * disk decision is the allocator's own (`readAdmissionHeadroom`, the same
 * check readiness uses), never a re-implementation of its policy here.
 */

export interface HostDiskSource {
  readAllocationReservation(): Promise<AllocationReservation>
  /** Same decision as readiness; false only for the admission rule's own refusal, rejects when it cannot decide. */
  readAdmissionHeadroom(expectedOutsideBytes?: number): Promise<boolean>
}

export interface HostSandboxSources {
  readonly disk: HostDiskSource
  /** Bytes one real job keeps outside its image: the value readiness passes to the same check. */
  readonly expectedOutsideBytes: () => Promise<number>
}

export interface HostNetworkSource {
  /** Owned leases under the lease manager's own ownership rules. */
  readonly countLeases: () => Promise<number>
  readonly poolCapacity: number
}

export interface HostSandboxFacts {
  readonly allocations: number
  readonly reservedOutsideBytes: number
  readonly freeBytes: number
  readonly headroom: boolean
}

export interface HostNetworkFacts {
  readonly leases: number
  readonly poolCapacity: number
}

const timing = (t: { intervalMs?: number; timeoutMs?: number }) => ({
  intervalMs: t.intervalMs ?? 15_000,
  // below the interval; a wait for the network lease lock can take up to 10 s
  timeoutMs: t.timeoutMs ?? 12_000,
})

export function createHostSandboxCollector(
  sources: HostSandboxSources,
  options: { intervalMs?: number; timeoutMs?: number } = {},
): CollectorDefinition<HostSandboxFacts> {
  return {
    name: "host_sandbox",
    ...timing(options),
    collect: async () => {
      const reservation = await sources.disk.readAllocationReservation()
      const outside = await sources.expectedOutsideBytes()
      const headroom = await sources.disk.readAdmissionHeadroom(outside)
      return {
        allocations: reservation.allocations,
        reservedOutsideBytes: reservation.reservedOutsideBytes,
        freeBytes: reservation.freeBytes,
        headroom,
      }
    },
    toGauges: (facts): GaugeValue[] => [
      { name: HOST.allocations, value: facts.allocations },
      { name: HOST.reservedOutside, value: facts.reservedOutsideBytes },
      { name: HOST.bundlesFree, value: facts.freeBytes },
      { name: HOST.headroom, value: facts.headroom ? 1 : 0 },
    ],
    owned: [
      { name: HOST.allocations },
      { name: HOST.reservedOutside },
      { name: HOST.bundlesFree },
      { name: HOST.headroom },
    ],
  }
}

export function createHostNetworkCollector(
  source: HostNetworkSource,
  options: { intervalMs?: number; timeoutMs?: number } = {},
): CollectorDefinition<HostNetworkFacts> {
  return {
    name: "host_network",
    ...timing(options),
    collect: async () => ({
      leases: await source.countLeases(),
      poolCapacity: source.poolCapacity,
    }),
    toGauges: (facts): GaugeValue[] => [
      { name: HOST.networkLeases, value: facts.leases },
      { name: HOST.networkCapacity, value: facts.poolCapacity },
    ],
    owned: [{ name: HOST.networkLeases }, { name: HOST.networkCapacity }],
  }
}
