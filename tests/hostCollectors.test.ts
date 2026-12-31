import { mkdir, mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  createCollectorRunner,
  eraseCollector,
} from "../services/observability/collector"
import { collectorMetricDefinitions } from "../services/observability/collectorMetrics"
import {
  createHostNetworkCollector,
  createHostSandboxCollector,
  type HostDiskSource,
} from "../services/observability/hostCollectors"
import {
  HOST,
  hostMetricDefinitions,
} from "../services/observability/hostMetrics"
import { createMetricsRegistry } from "../services/observability/metricsRegistry"
import type { AllocationReservation } from "../services/preview-worker/gvisor/sandboxDisk"
import {
  LoopbackSandboxDiskManager,
  MIN_SANDBOX_DISK_LIMIT_BYTES,
} from "../services/preview-worker/gvisor/sandboxDisk"
import type { ProcessRunner } from "../services/preview-worker/gvisor/processRunner"

/** The gauges of a collector for facts it has just collected (undefined would be a rejected result). */
function gaugesFor<T>(
  collector: {
    toGauges: (
      facts: T,
    ) => readonly { name: string; value: number }[] | undefined
  },
  facts: T,
) {
  const gauges = collector.toGauges(facts)
  if (gauges === undefined) throw new Error("rejected result")
  return gauges
}

const reservation = (
  over: Partial<AllocationReservation> = {},
): AllocationReservation => ({
  allocations: 2,
  reservedOutsideBytes: 300,
  freeBytes: 10_000,
  ...over,
})

/** A disk source that records every call, and refuses anything it is not meant to be asked. */
function recordingDisk(
  over: {
    reservation?: () => Promise<AllocationReservation>
    headroom?: (outside?: number) => Promise<boolean>
  } = {},
) {
  const calls: string[] = []
  const source: HostDiskSource = {
    readAllocationReservation: async () => {
      calls.push("readAllocationReservation")
      return (over.reservation ?? (async () => reservation()))()
    },
    readAdmissionHeadroom: async (outside) => {
      calls.push(`readAdmissionHeadroom(${String(outside)})`)
      return (over.headroom ?? (async () => true))(outside)
    },
  }
  // anything else on the object (createAllocation, destroyAllocation, reap...) would be a start of work: it throws
  const guarded = new Proxy(source, {
    get(target, property) {
      if (property in target) return Reflect.get(target, property) as unknown
      throw new Error(`forbidden call on the disk manager: ${String(property)}`)
    },
  })
  return { source: guarded, calls }
}

describe("host_sandbox collector", () => {
  it("reports the allocator's own numbers and its own admission decision, asked with the same outside bytes readiness uses", async () => {
    const { source, calls } = recordingDisk()
    const collector = createHostSandboxCollector({
      disk: source,
      expectedOutsideBytes: async () => 777,
    })
    const facts = await collector.collect(new AbortController().signal)
    expect(facts).toEqual({
      allocations: 2,
      reservedOutsideBytes: 300,
      freeBytes: 10_000,
      headroom: true,
    })
    expect(calls).toEqual([
      "readAllocationReservation",
      "readAdmissionHeadroom(777)",
    ])
    expect(gaugesFor(collector, facts)).toEqual([
      { name: HOST.allocations, value: 2 },
      { name: HOST.reservedOutside, value: 300 },
      { name: HOST.bundlesFree, value: 10_000 },
      { name: HOST.headroom, value: 1 },
    ])
  })
  it("a refusal is a real 0 headroom", async () => {
    const { source } = recordingDisk({ headroom: async () => false })
    const collector = createHostSandboxCollector({
      disk: source,
      expectedOutsideBytes: async () => 0,
    })
    const gauges = gaugesFor(
      collector,
      await collector.collect(new AbortController().signal),
    )
    expect(gauges.find((g) => g.name === HOST.headroom)?.value).toBe(0)
  })
  it.each([
    [
      "the reservation cannot be read",
      { reservation: async () => Promise.reject(new Error("statfs failed")) },
    ],
    [
      "the admission decision cannot be made",
      { headroom: async () => Promise.reject(new Error("raced twice")) },
    ],
  ])(
    "when %s the whole collection fails: nothing is 0",
    async (_label, over) => {
      const { source } = recordingDisk(over)
      const collector = createHostSandboxCollector({
        disk: source,
        expectedOutsideBytes: async () => 0,
      })
      await expect(
        Promise.resolve(collector.collect(new AbortController().signal)),
      ).rejects.toThrow()
      const outsideFails = createHostSandboxCollector({
        disk: recordingDisk().source,
        expectedOutsideBytes: async () =>
          Promise.reject(new Error("rootfs unreadable")),
      })
      await expect(
        Promise.resolve(outsideFails.collect(new AbortController().signal)),
      ).rejects.toThrow("rootfs unreadable")
    },
  )
  it("owns exactly its four gauges, with timing shorter than the interval", () => {
    const collector = createHostSandboxCollector({
      disk: recordingDisk().source,
      expectedOutsideBytes: async () => 0,
    })
    expect(collector.name).toBe("host_sandbox")
    expect(collector.owned.map((s) => s.name)).toEqual([
      HOST.allocations,
      HOST.reservedOutside,
      HOST.bundlesFree,
      HOST.headroom,
    ])
    expect(collector.timeoutMs).toBeLessThan(collector.intervalMs)
  })
})

describe("host_network collector", () => {
  it("reports the lease count from the lease manager and the pool capacity, and asks nothing else", async () => {
    const calls: string[] = []
    const collector = createHostNetworkCollector({
      countLeases: async () => {
        calls.push("countLeases")
        return 5
      },
      poolCapacity: 16_384,
    })
    const facts = await collector.collect(new AbortController().signal)
    expect(facts).toEqual({ leases: 5, poolCapacity: 16_384 })
    expect(calls).toEqual(["countLeases"])
    expect(gaugesFor(collector, facts)).toEqual([
      { name: HOST.networkLeases, value: 5 },
      { name: HOST.networkCapacity, value: 16_384 },
    ])
    expect(collector.name).toBe("host_network")
    expect(collector.timeoutMs).toBeLessThan(collector.intervalMs)
  })
  it("zero leases is a real zero; a failing lease read is an error, never 0", async () => {
    const zero = createHostNetworkCollector({
      countLeases: async () => 0,
      poolCapacity: 4,
    })
    expect(
      gaugesFor(zero, await zero.collect(new AbortController().signal))[0]
        ?.value,
    ).toBe(0)
    const broken = createHostNetworkCollector({
      countLeases: async () =>
        Promise.reject(new Error("lease marker corrupt")),
      poolCapacity: 4,
    })
    await expect(
      Promise.resolve(broken.collect(new AbortController().signal)),
    ).rejects.toThrow()
  })
})

describe("through the runner: unknown, stale, timeout and atomic commit, as for every collector", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })
  function run(disk: HostDiskSource, interval = 1_000) {
    const registry = createMetricsRegistry([
      ...collectorMetricDefinitions(),
      ...hostMetricDefinitions(),
    ])
    const runner = createCollectorRunner({
      registry,
      collectors: [
        eraseCollector(
          createHostSandboxCollector(
            { disk, expectedOutsideBytes: async () => 0 },
            { intervalMs: interval, timeoutMs: 400 },
          ),
        ),
      ],
      now: () => Date.now(),
    })
    const sample = (name: string) =>
      registry.snapshot().families.find((f) => f.name === name)?.samples[0]
        ?.value
    return { runner, sample }
  }

  it("a failed first read leaves every host gauge unknown, then a good one fills them all together", async () => {
    let healthy = false
    const { source } = recordingDisk({
      reservation: async () =>
        healthy ? reservation() : Promise.reject(new Error("down")),
    })
    const { runner, sample } = run(source)
    runner.start()
    await vi.advanceTimersByTimeAsync(1)
    expect(sample(HOST.allocations)).toBeUndefined()
    expect(sample(HOST.headroom)).toBeUndefined()
    healthy = true
    await vi.advanceTimersByTimeAsync(1_000)
    expect(sample(HOST.allocations)).toBe(2)
    expect(sample(HOST.reservedOutside)).toBe(300)
    expect(sample(HOST.bundlesFree)).toBe(10_000)
    expect(sample(HOST.headroom)).toBe(1)
    await runner.stop()
  })
  it("failures keep the last values while fresh and omit them once stale, never writing 0", async () => {
    let healthy = true
    const { source } = recordingDisk({
      reservation: async () =>
        healthy
          ? reservation({ allocations: 7 })
          : Promise.reject(new Error("down")),
    })
    const { runner, sample } = run(source)
    runner.start()
    await vi.advanceTimersByTimeAsync(1)
    healthy = false
    await vi.advanceTimersByTimeAsync(3_000)
    runner.freshen()
    expect(sample(HOST.allocations)).toBe(7)
    await vi.advanceTimersByTimeAsync(1_500)
    runner.freshen()
    expect(sample(HOST.allocations)).toBeUndefined()
    await runner.stop()
  })
  it("a read that never completes is one timeout and no second read starts", async () => {
    let calls = 0
    const { source } = recordingDisk({
      reservation: () => {
        calls += 1
        return new Promise(() => undefined)
      },
    })
    const { runner } = run(source)
    runner.start()
    await vi.advanceTimersByTimeAsync(1)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(calls).toBe(1)
    const stopping = runner.stop()
    await vi.advanceTimersByTimeAsync(2_100)
    await stopping
  })
})

describe("against the real allocator rules (LoopbackSandboxDiskManager on a temporary directory)", () => {
  let bundlesRootDir: string
  const tools: ProcessRunner & { calls: string[] } = {
    calls: [],
    run: async (command: string) => {
      tools.calls.push(command)
      return { exitCode: 0, timedOut: false, stdout: "", stderr: "" }
    },
  }
  beforeEach(async () => {
    bundlesRootDir = await mkdtemp(path.join(os.tmpdir(), "peephole-m5-"))
    tools.calls.length = 0
  })
  afterEach(async () => {
    await rm(bundlesRootDir, { recursive: true, force: true })
  })
  const hard = MIN_SANDBOX_DISK_LIMIT_BYTES
  const reserve = 2 * MIN_SANDBOX_DISK_LIMIT_BYTES
  const manager = (available: number) =>
    new LoopbackSandboxDiskManager({
      bundlesRootDir,
      hardLimitBytes: hard,
      minimumHostReserveBytes: reserve,
      processRunner: tools,
      statFilesystem: async () => ({
        bavail: available,
        bsize: 1,
        ffree: 1000,
      }),
      bootId: async () => "boot-test",
      processExists: (pid) => pid === process.pid,
      chownPath: async () => undefined,
      syncDirectory: async () => undefined,
    })

  it("the metric values are the allocator's: allocations, reserved bytes, free bytes and the headroom flip at the real boundary", async () => {
    await mkdir(bundlesRootDir, { recursive: true })
    const outside = 7
    const seed = manager(Number.MAX_SAFE_INTEGER)
    await seed.createAllocation({ expectedOutsideBytes: 10 })
    await seed.createAllocation({ expectedOutsideBytes: 25 })
    const boundary = hard + reserve + outside + 35
    const callsBefore = tools.calls.length

    for (const [available, expected] of [
      [boundary, 1],
      [boundary - 1, 0],
      [boundary + 1000, 1],
    ] as const) {
      const collector = createHostSandboxCollector({
        disk: manager(available),
        expectedOutsideBytes: async () => outside,
      })
      const gauges = gaugesFor(
        collector,
        await collector.collect(new AbortController().signal),
      )
      const value = (name: string) => gauges.find((g) => g.name === name)?.value
      expect(value(HOST.allocations)).toBe(2)
      expect(value(HOST.reservedOutside)).toBe(35)
      expect(value(HOST.bundlesFree)).toBe(available)
      expect(value(HOST.headroom)).toBe(expected)
    }
    // collecting runs no host tool: nothing was allocated, mounted, detached or killed
    expect(tools.calls.length).toBe(callsBefore)
  })
  it("a missing bundles root is unknown, and collecting does not create it", async () => {
    await rm(bundlesRootDir, { recursive: true, force: true })
    const collector = createHostSandboxCollector({
      disk: manager(1e12),
      expectedOutsideBytes: async () => 0,
    })
    await expect(
      Promise.resolve(collector.collect(new AbortController().signal)),
    ).rejects.toThrow()
    const { stat } = await import("node:fs/promises")
    await expect(stat(bundlesRootDir)).rejects.toMatchObject({ code: "ENOENT" })
  })
})
