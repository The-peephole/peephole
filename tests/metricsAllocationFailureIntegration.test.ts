import { readFileSync } from "node:fs"
import { lstat, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import {
  createHostSandboxCollector,
  type HostDiskSource,
} from "../services/observability/hostCollectors"
import {
  HOST,
  createHostObservers,
  hostMetricDefinitions,
} from "../services/observability/hostMetrics"
import { createMetricsRegistry } from "../services/observability/metricsRegistry"
import {
  GVisorSandboxProvisioner,
  type SandboxAdmissionResult,
} from "../services/preview-worker/gvisor/gvisorSandboxProvisioner"
import type { ProcessRunner } from "../services/preview-worker/gvisor/processRunner"
import {
  InsufficientHostDiskSpaceError,
  LoopbackSandboxDiskManager,
  MIN_SANDBOX_DISK_LIMIT_BYTES,
  removeDirectoryRecursively,
  type LoopbackSandboxDiskManagerOptions,
} from "../services/preview-worker/gvisor/sandboxDisk"
import { portableRootfsCopier } from "./support/portableRootfsCopier"

/**
 * What the metrics say about the host after an allocation that fails once its
 * bundle was published (the case the cleanup-under-lock fix is about), through
 * the real allocator and the real host collector. The tests run only on a tree
 * that has the fix: without it the failure path waits for its own lock.
 */
const fixed = readFileSync(
  "services/preview-worker/gvisor/sandboxDisk.ts",
  "utf8",
).includes("retireUnderLock")

const tools: ProcessRunner & { findmntError: boolean } = {
  findmntError: false,
  run: async (command: string) => {
    if (command === "findmnt" && tools.findmntError)
      return {
        exitCode: 1,
        timedOut: false,
        stdout: "",
        stderr: "findmnt failed",
      }
    if (command === "runsc")
      return { exitCode: 0, timedOut: false, stdout: "[]", stderr: "" }
    if (command === "losetup")
      return {
        exitCode: 0,
        timedOut: false,
        stdout: JSON.stringify({ loopdevices: [] }),
        stderr: "",
      }
    if (command === "findmnt")
      return { exitCode: 1, timedOut: false, stdout: "", stderr: "" }
    return { exitCode: 0, timedOut: false, stdout: "", stderr: "" }
  },
}

describe.skipIf(!fixed)(
  "metrics after an allocation that failed once its bundle was published",
  () => {
    let bundlesRootDir: string
    let baseRootfsImage: string
    beforeEach(async () => {
      bundlesRootDir = await mkdtemp(
        path.join(os.tmpdir(), "peephole-m5-fail-"),
      )
      baseRootfsImage = await mkdtemp(
        path.join(os.tmpdir(), "peephole-m5-base-"),
      )
      await writeFile(path.join(baseRootfsImage, "base-file"), "trusted")
      tools.findmntError = false
    })
    afterEach(async () => {
      await rm(bundlesRootDir, { recursive: true, force: true })
      await rm(baseRootfsImage, { recursive: true, force: true })
    })
    const hard = MIN_SANDBOX_DISK_LIMIT_BYTES
    const clock = () => {
      let t = Date.now()
      return () => new Date((t += 20_000))
    }
    const manager = (
      stat: LoopbackSandboxDiskManagerOptions["statFilesystem"],
      over: Partial<LoopbackSandboxDiskManagerOptions> = {},
    ) =>
      new LoopbackSandboxDiskManager({
        bundlesRootDir,
        hardLimitBytes: hard,
        minimumHostReserveBytes: 2 * hard,
        processRunner: tools,
        statFilesystem: stat,
        now: clock(),
        bootId: async () => "boot-test",
        processExists: (pid) => pid === process.pid,
        chownPath: async () => undefined,
        syncDirectory: async () => undefined,
        ...over,
      })
    const afterFallocate = () => {
      let calls = 0
      return async () => ({
        bavail: ++calls === 1 ? Number.MAX_SAFE_INTEGER : 1,
        bsize: 1,
        ffree: 10,
      })
    }
    const plenty = async () => ({
      bavail: Number.MAX_SAFE_INTEGER,
      bsize: 1,
      ffree: 10,
    })

    async function observe(disks: LoopbackSandboxDiskManager) {
      const registry = createMetricsRegistry(hostMetricDefinitions())
      const results: SandboxAdmissionResult[] = []
      const observers = createHostObservers(registry)
      const provisioner = new GVisorSandboxProvisioner({
        baseRootfsImage,
        rootfsCopier: portableRootfsCopier,
        bundlesRootDir,
        processRunner: tools,
        diskManager: disks,
        admissionObserver: {
          record: (result) => {
            results.push(result)
            observers.sandbox.record(result)
          },
        },
      })
      const failure = await provisioner
        .allocate("job-x")
        .catch((error: unknown) => error)
      const collector = createHostSandboxCollector({
        disk: manager(plenty) as unknown as HostDiskSource,
        expectedOutsideBytes: async () => 0,
      })
      const gauges =
        collector.toGauges(
          await collector.collect(new AbortController().signal),
        ) ?? []
      const gauge = (name: string) => gauges.find((g) => g.name === name)?.value
      return { failure, results, gauge, registry }
    }

    it("cleanup succeeded: refused_disk with the original typed error, and no allocation or reservation is left", async () => {
      const { failure, results, gauge } = await observe(
        manager(afterFallocate()),
      )
      expect(failure).toBeInstanceOf(InsufficientHostDiskSpaceError)
      expect(failure).not.toBeInstanceOf(AggregateError)
      expect(results).toEqual(["refused_disk"])
      expect(gauge(HOST.allocations)).toBe(0)
      expect(gauge(HOST.reservedOutside)).toBe(0)
      expect(await readdir(bundlesRootDir)).toEqual([])
    })

    it("cleanup failed after retiring: still refused_disk, the cleanup failure is not hidden (an AggregateError, a retired bundle awaiting the sweep) and the reservation is released", async () => {
      const removal = new Error("recursive removal failed")
      const { failure, results, gauge } = await observe(
        manager(afterFallocate(), {
          removeDirectory: async () => {
            throw removal
          },
        }),
      )
      expect(failure).toBeInstanceOf(AggregateError)
      expect((failure as AggregateError).errors[1]).toBe(removal)
      expect(results).toEqual(["refused_disk"])
      expect(gauge(HOST.allocations)).toBe(0)
      expect(gauge(HOST.reservedOutside)).toBe(0)
      const names = await readdir(bundlesRootDir)
      expect(
        names.filter((n) => n.startsWith(".peephole-destroying-")),
      ).toHaveLength(1)
    })

    it("the safety proof of cleanup failed: the bundle is kept and visibly counted and reserved (fail closed), and the result is still refused_disk", async () => {
      tools.findmntError = true
      const { failure, results, gauge } = await observe(
        manager(afterFallocate()),
      )
      expect(failure).toBeInstanceOf(AggregateError)
      expect(results).toEqual(["refused_disk"])
      expect(gauge(HOST.allocations)).toBe(1) // still there, and the gauge says so
      expect(gauge(HOST.reservedOutside)).toBeGreaterThan(0)
      tools.findmntError = false
      expect((await readdir(bundlesRootDir)).length).toBeGreaterThan(0)
      await lstat(bundlesRootDir)
    })

    it("a failure that is not the disk rule (a failing fallocate) is failed, and its cleanup is as complete", async () => {
      const runner: ProcessRunner = {
        run: async (command: string, args: string[], options) =>
          command === "fallocate"
            ? {
                exitCode: 1,
                timedOut: false,
                stdout: "",
                stderr: "fallocate: No space left on device",
              }
            : tools.run(command, args, options),
      }
      const { failure, results, gauge } = await observe(
        manager(plenty, { processRunner: runner }),
      )
      expect(failure).toBeInstanceOf(Error)
      expect(failure).not.toBeInstanceOf(InsufficientHostDiskSpaceError)
      expect(results).toEqual(["failed"]) // a tool's ENOSPC is not the admission rule's refusal
      expect(gauge(HOST.allocations)).toBe(0)
      expect(await readdir(bundlesRootDir)).toEqual([])
      void removeDirectoryRecursively
    })
  },
)
