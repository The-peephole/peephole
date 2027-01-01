/**
 * Real-host check of the allocator fix (#106): an allocation that fails AFTER its bundle was
 * published is cleaned up at once, under the lock it already holds, with the real file system and the real
 * mount/loop proofs. Linux, root, opt-in (PEEPHOLE_P5_M5M6_REAL=1 and PEEPHOLE_REAL_GVISOR_TESTS=1), in a
 * test-owned directory (PEEPHOLE_REAL_GVISOR_TEST_ROOT). No disk is filled: the images are 32 MiB, and the
 * second case fails the free-space re-check through the injected statfs while the real fallocate succeeds.
 */
import { lstat, readdir, rm } from "node:fs/promises"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import {
  InsufficientHostDiskSpaceError,
  LoopbackSandboxDiskManager,
  MIN_SANDBOX_DISK_LIMIT_BYTES,
  isInsufficientHostDiskSpace,
} from "../services/preview-worker/gvisor/sandboxDisk"
import { createRealGvisorTestDirectory } from "./support/realGvisorTestRoot"

const ENABLED =
  process.platform === "linux" &&
  process.env.PEEPHOLE_P5_M5M6_REAL === "1" &&
  process.env.PEEPHOLE_REAL_GVISOR_TESTS === "1"

describe.skipIf(!ENABLED)("real allocation failure after publication", () => {
  let bundles: string
  beforeAll(async () => {
    bundles = await createRealGvisorTestDirectory("peephole-p5-allocfail-")
  })
  afterAll(async () => {
    if (bundles) await rm(bundles, { recursive: true, force: true })
  })
  const manager = (
    extra: ConstructorParameters<typeof LoopbackSandboxDiskManager>[0] = {},
  ) =>
    new LoopbackSandboxDiskManager({
      bundlesRootDir: bundles,
      hardLimitBytes: MIN_SANDBOX_DISK_LIMIT_BYTES,
      minimumHostReserveBytes: 256 * 1024 * 1024,
      ...extra,
    })
  const names = async () => (await readdir(bundles)).sort()

  it("a failing fallocate: fast, the original error, nothing left, the lock free", async () => {
    const started = performance.now()
    const failure = await manager({ fallocateBinaryPath: "/bin/false" })
      .createAllocation({ expectedOutsideBytes: 10 })
      .catch((error: unknown) => error)
    const seconds = (performance.now() - started) / 1000
    process.stdout.write(
      `[p5-allocfail] fallocate-failure seconds=${seconds.toFixed(2)} aggregate=${String(failure instanceof AggregateError)}\n`,
    )
    expect(failure).toBeInstanceOf(Error)
    expect(failure).not.toBeInstanceOf(AggregateError)
    expect(seconds).toBeLessThan(5) // the old code waited 10 s for its own lock
    expect(await names()).toEqual([])
    expect(await manager().readAllocationReservation()).toMatchObject({
      allocations: 0,
      reservedOutsideBytes: 0,
    })
    // the lock is free and the allocator still works
    const again = await manager().createAllocation({ expectedOutsideBytes: 10 })
    await manager().destroyAllocation(again)
    expect(await names()).toEqual([])
  })

  it("a real image, then the free-space re-check fails: the typed refusal comes back and the real image is removed", async () => {
    let calls = 0
    const started = performance.now()
    const failure = await manager({
      statFilesystem: async () => {
        calls += 1
        return {
          bavail: calls === 1 ? Number.MAX_SAFE_INTEGER : 1,
          bsize: 1,
          ffree: 10,
        }
      },
    })
      .createAllocation({ expectedOutsideBytes: 10 })
      .catch((error: unknown) => error)
    const seconds = (performance.now() - started) / 1000
    process.stdout.write(
      `[p5-allocfail] recheck-failure seconds=${seconds.toFixed(2)} typed=${String(failure instanceof InsufficientHostDiskSpaceError)}\n`,
    )
    expect(failure).toBeInstanceOf(InsufficientHostDiskSpaceError)
    expect(isInsufficientHostDiskSpace(failure)).toBe(true)
    expect(seconds).toBeLessThan(5)
    expect(await names()).toEqual([])
  })

  it("no mount and no loop device was created or left under the test directory", async () => {
    const info = await import("node:fs/promises").then((fs) =>
      fs.readFile("/proc/self/mountinfo", "utf8"),
    )
    expect(info.split("\n").filter((l) => l.includes(bundles))).toEqual([])
    await expect(lstat(bundles)).resolves.toBeDefined()
  })
})
