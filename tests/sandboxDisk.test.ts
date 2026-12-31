import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import type {
  ProcessRunner,
  ProcessRunResult,
} from "../services/preview-worker/gvisor/processRunner"
import {
  InsufficientHostDiskSpaceError,
  type SandboxDiskAllocation,
  LoopbackSandboxDiskManager,
  isInsufficientHostDiskSpace,
  MIN_SANDBOX_DISK_LIMIT_BYTES,
  removeDirectoryRecursively,
  type LoopbackSandboxDiskManagerOptions,
} from "../services/preview-worker/gvisor/sandboxDisk"
import { GVisorOrphanReaper } from "../services/preview-worker/gvisor/gvisorOrphanReaper"

class LoopTools implements ProcessRunner {
  readonly calls: Array<{ command: string; args: string[] }> = []
  loop: { name: string; backingFile: string } | null = null
  mounted: { source: string; target: string; fstype: string } | null = null
  failCommand: string | null = null
  failDetach = false
  wrongMountSource = false
  findmntError = false
  onFallocate: ((imagePath: string) => Promise<void>) | null = null

  async run(command: string, args: string[]): Promise<ProcessRunResult> {
    this.calls.push({ command, args })
    if (command === this.failCommand) return failed(`${command} failed`)
    if (command === "fallocate" && this.onFallocate) {
      await this.onFallocate(args.at(-1) ?? "")
    }
    if (command === "runsc" && args.includes("list")) {
      return succeeded("[]")
    }
    if (command === "losetup" && args.includes("--find")) {
      this.loop = { name: "/dev/loop7", backingFile: args.at(-1) ?? "" }
      return succeeded(this.loop.name)
    }
    if (command === "losetup" && args.includes("--list")) {
      return succeeded(
        JSON.stringify({
          loopdevices: this.loop
            ? [{ name: this.loop.name, "back-file": this.loop.backingFile }]
            : [],
        }),
      )
    }
    if (command === "losetup" && args.includes("--detach")) {
      if (this.failDetach) return failed("detach failed")
      this.loop = null
      return succeeded()
    }
    if (command === "mount") {
      this.mounted = {
        source: args.at(-2) ?? "",
        target: args.at(-1) ?? "",
        fstype: "ext4",
      }
      return succeeded()
    }
    if (command === "umount") {
      if (this.mounted) {
        await rm(path.join(this.mounted.target, ".home"), {
          recursive: true,
          force: true,
        })
      }
      this.mounted = null
      return succeeded()
    }
    if (command === "findmnt") {
      if (this.findmntError) return failed("findmnt failed")
      if (!this.mounted) return { ...succeeded(), exitCode: 1 }
      return succeeded(
        JSON.stringify({
          filesystems: [
            {
              ...this.mounted,
              source: this.wrongMountSource
                ? "/dev/loop999"
                : this.mounted.source,
            },
          ],
        }),
      )
    }
    return succeeded()
  }
}

function succeeded(stdout = ""): ProcessRunResult {
  return { exitCode: 0, timedOut: false, stdout, stderr: "" }
}

function failed(stderr: string): ProcessRunResult {
  return { exitCode: 1, timedOut: false, stdout: "", stderr }
}

// The production allocation lock is released by renaming its directory, which Windows
// refuses while a contending caller holds a handle on it. In-process lock contention is
// therefore only exercised on Linux (the only platform the disk manager runs on).
const itOnLinux = process.platform === "win32" ? it.skip : it

describe("LoopbackSandboxDiskManager", () => {
  let bundlesRootDir: string
  let tools: LoopTools
  let ownershipChanges: Array<{ candidate: string; uid: number; gid: number }>

  beforeEach(async () => {
    bundlesRootDir = await mkdtemp(path.join(os.tmpdir(), "peephole-disks-"))
    tools = new LoopTools()
    ownershipChanges = []
  })

  afterEach(async () => {
    await rm(bundlesRootDir, { recursive: true, force: true })
  })

  function manager(
    availableBytes = Number.MAX_SAFE_INTEGER,
    overrides: Partial<LoopbackSandboxDiskManagerOptions> = {},
  ) {
    return new LoopbackSandboxDiskManager({
      bundlesRootDir,
      hardLimitBytes: MIN_SANDBOX_DISK_LIMIT_BYTES,
      minimumHostReserveBytes: 2 * MIN_SANDBOX_DISK_LIMIT_BYTES,
      processRunner: tools,
      statFilesystem: async () => ({
        bavail: availableBytes,
        bsize: 1,
        ffree: 1000,
      }),
      bootId: async () => "boot-test",
      // Only this process is alive, so concurrent callers in the test do not
      // mistake a live in-process lock holder for a dead one.
      processExists: (pid) => pid === process.pid,
      chownPath: async (candidate, uid, gid) => {
        ownershipChanges.push({ candidate, uid, gid })
      },
      syncDirectory: async () => undefined,
      ...overrides,
    })
  }

  function transactionPaths(
    allocationId = "a".repeat(32),
    transactionId = "b".repeat(32),
  ) {
    const bundleDir = path.join(bundlesRootDir, `peephole-${allocationId}`)
    return {
      allocationId,
      bundleDir,
      imagePath: path.join(bundleDir, "workspace.img"),
      mountpoint: path.join(bundleDir, "workspace"),
      temporaryDir: path.join(
        bundlesRootDir,
        `.peephole-allocating-${allocationId}-${transactionId}`,
      ),
    }
  }

  function markerFor(paths: ReturnType<typeof transactionPaths>) {
    return {
      version: 1,
      allocationId: paths.allocationId,
      bundlePath: paths.bundleDir,
      imagePath: paths.imagePath,
      mountpoint: paths.mountpoint,
      reservedOutsideBytes: 123,
    }
  }

  it("creates a random marker identity and orders preallocation, loop, ext4, mount, then verification", async () => {
    const disks = manager()
    const allocation = await disks.createAllocation({
      expectedOutsideBytes: 123,
    })
    expect(path.basename(allocation.bundleDir)).toMatch(
      /^peephole-[a-f\d]{32}$/,
    )
    const marker = JSON.parse(
      await readFile(
        path.join(allocation.bundleDir, ".peephole-sandbox.json"),
        "utf8",
      ),
    )
    expect(marker).toMatchObject({
      version: 1,
      allocationId: allocation.allocationId,
      bundlePath: allocation.bundleDir,
      imagePath: allocation.imagePath,
      mountpoint: allocation.mountpoint,
      reservedOutsideBytes: 123,
    })

    await disks.updateReservedOutsideBytes(allocation, 456)
    const handle = await disks.mountWorkspace(allocation, {
      remainingOutsideBytes: 456,
    })
    expect(handle.rootDir).toBe(allocation.mountpoint)
    expect(tools.calls.map((call) => call.command).slice(0, 5)).toEqual([
      "fallocate",
      "losetup",
      "mkfs.ext4",
      "mount",
      "findmnt",
    ])
    expect(
      tools.calls.find((call) => call.command === "fallocate")?.args,
    ).toEqual([
      "--length",
      String(MIN_SANDBOX_DISK_LIMIT_BYTES),
      allocation.imagePath,
    ])
    expect(
      tools.calls.find((call) => call.command === "mkfs.ext4")?.args,
    ).toEqual(
      expect.arrayContaining(["-F", "-m", "0", "nodiscard", "/dev/loop7"]),
    )
    expect(
      tools.calls.find((call) => call.command === "mount")?.args.join(" "),
    ).toContain("rw,nodev,nosuid,noatime,nodiscard")
    expect(ownershipChanges).toEqual([
      { candidate: allocation.mountpoint, uid: 65_534, gid: 65_534 },
      {
        candidate: path.join(allocation.mountpoint, ".home"),
        uid: 65_534,
        gid: 65_534,
      },
      {
        candidate: path.join(allocation.mountpoint, ".home", ".npm"),
        uid: 65_534,
        gid: 65_534,
      },
    ])

    await disks.destroyAllocation(allocation)
    expect(tools.calls.map((call) => call.command).slice(-8)).toEqual([
      "findmnt",
      "losetup",
      "umount",
      "findmnt",
      "losetup",
      "losetup",
      "losetup",
      "findmnt",
    ])
    await expect(lstat(allocation.bundleDir)).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("fails admission before rootfs copy when hard cap, outside bytes, and reserve do not fit", async () => {
    const required = 3 * MIN_SANDBOX_DISK_LIMIT_BYTES + 10
    await expect(
      manager(required - 1).createAllocation({ expectedOutsideBytes: 10 }),
    ).rejects.toThrow(/Insufficient host disk space/)
    expect(await manager().listOwnedAllocations()).toEqual([])
  })

  it("counts existing marker reservations so concurrent jobs cannot reuse pending headroom", async () => {
    const outsideBytes = 10
    const available = 3 * MIN_SANDBOX_DISK_LIMIT_BYTES + outsideBytes
    const disks = manager(available)
    await disks.createAllocation({ expectedOutsideBytes: outsideBytes })

    await expect(
      disks.createAllocation({ expectedOutsideBytes: outsideBytes }),
    ).rejects.toThrow(/Insufficient host disk space/)
  })

  it("fails closed when mount source does not match the exact loop backing file", async () => {
    const disks = manager()
    const allocation = await disks.createAllocation({ expectedOutsideBytes: 0 })
    await disks.updateReservedOutsideBytes(allocation, 0)
    tools.wrongMountSource = true
    await expect(
      disks.mountWorkspace(allocation, { remainingOutsideBytes: 0 }),
    ).rejects.toThrow(/partial resources could not be cleaned safely/)
    expect(tools.calls.some((call) => call.command === "umount")).toBe(false)
    expect(tools.calls.some((call) => call.args.includes("--detach"))).toBe(
      false,
    )
    expect(await disks.readOwnedAllocation(allocation.bundleDir)).not.toBeNull()
  })

  it("does not detach or remove when loop backing identity changes", async () => {
    const disks = manager()
    const allocation = await disks.createAllocation({ expectedOutsideBytes: 0 })
    await disks.updateReservedOutsideBytes(allocation, 0)
    await disks.mountWorkspace(allocation, { remainingOutsideBytes: 0 })
    if (!tools.loop) throw new Error("expected loop")
    tools.loop.backingFile = path.join(bundlesRootDir, "unrelated.img")

    await expect(disks.destroyAllocation(allocation)).rejects.toThrow(
      /backing file/,
    )
    expect(tools.calls.some((call) => call.args.includes("--detach"))).toBe(
      false,
    )
    expect(await disks.readOwnedAllocation(allocation.bundleDir)).not.toBeNull()
  })

  it("treats a findmnt diagnostic failure as unknown state, not as no mount", async () => {
    const disks = manager()
    const allocation = await disks.createAllocation({ expectedOutsideBytes: 0 })
    await disks.updateReservedOutsideBytes(allocation, 0)
    await disks.mountWorkspace(allocation, { remainingOutsideBytes: 0 })
    tools.findmntError = true

    await expect(disks.destroyAllocation(allocation)).rejects.toThrow(
      /findmnt failed/,
    )
    expect(tools.calls.some((call) => call.args.includes("--detach"))).toBe(
      false,
    )
    expect(await disks.readOwnedAllocation(allocation.bundleDir)).not.toBeNull()
  })

  it("stops cleanup after umount failure and preserves the bundle and loop", async () => {
    const disks = manager()
    const allocation = await disks.createAllocation({ expectedOutsideBytes: 0 })
    await disks.updateReservedOutsideBytes(allocation, 0)
    await disks.mountWorkspace(allocation, { remainingOutsideBytes: 0 })
    tools.failCommand = "umount"

    await expect(disks.destroyAllocation(allocation)).rejects.toThrow(
      /umount failed/,
    )
    expect(tools.loop?.name).toBe("/dev/loop7")
    expect(await disks.readOwnedAllocation(allocation.bundleDir)).not.toBeNull()
  })

  it("stops before image or bundle removal when loop detach fails", async () => {
    const disks = manager()
    const allocation = await disks.createAllocation({ expectedOutsideBytes: 0 })
    await disks.updateReservedOutsideBytes(allocation, 0)
    await disks.mountWorkspace(allocation, { remainingOutsideBytes: 0 })
    tools.failDetach = true

    await expect(disks.destroyAllocation(allocation)).rejects.toThrow(
      /detach failed/,
    )
    expect(tools.loop?.backingFile).toBe(allocation.imagePath)
    expect(await disks.readOwnedAllocation(allocation.bundleDir)).not.toBeNull()
  })

  it("cleans a partial setup after mkfs failure without deleting the owned bundle", async () => {
    const disks = manager()
    const allocation = await disks.createAllocation({ expectedOutsideBytes: 0 })
    await disks.updateReservedOutsideBytes(allocation, 0)
    tools.failCommand = "mkfs.ext4"

    await expect(
      disks.mountWorkspace(allocation, { remainingOutsideBytes: 0 }),
    ).rejects.toThrow(/mkfs.ext4 failed/)
    expect(tools.loop).toBeNull()
    expect(await disks.readOwnedAllocation(allocation.bundleDir)).not.toBeNull()
  })

  it("ignores unrelated names but fails closed on a marker-corrupt Peephole-shaped bundle", async () => {
    const disks = manager()
    const unrelated = path.join(bundlesRootDir, "unrelated")
    await mkdir(unrelated)
    expect(await disks.listOwnedAllocations()).toEqual([])

    const allocation = await disks.createAllocation({ expectedOutsideBytes: 0 })
    await rm(path.join(allocation.bundleDir, ".peephole-sandbox.json"))
    await expect(disks.listOwnedAllocations()).rejects.toThrow()
    expect(await lstat(allocation.bundleDir)).toMatchObject({})
  })

  it("never follows a marker path outside the canonical direct-child allocation", async () => {
    const disks = manager()
    const allocation = await disks.createAllocation({ expectedOutsideBytes: 0 })
    const unrelated = path.join(bundlesRootDir, "do-not-remove")
    await writeFile(unrelated, "safe")
    const markerPath = path.join(allocation.bundleDir, ".peephole-sandbox.json")
    const marker = JSON.parse(await readFile(markerPath, "utf8"))
    marker.imagePath = unrelated
    await writeFile(markerPath, JSON.stringify(marker))

    await expect(disks.destroyAllocation(allocation)).rejects.toThrow(
      /marker does not match canonical paths/,
    )
    await expect(readFile(unrelated, "utf8")).resolves.toBe("safe")
  })

  it("recovers an empty transactional directory left after temporary mkdir", async () => {
    const paths = transactionPaths()
    const lockDir = path.join(bundlesRootDir, ".peephole-disk-allocation.lock")
    await mkdir(paths.temporaryDir)
    await mkdir(lockDir)
    await writeFile(
      path.join(lockDir, "owner.json"),
      JSON.stringify({
        version: 1,
        pid: 4242,
        bootId: "boot-test",
        createdAt: new Date(0).toISOString(),
      }),
    )

    await manager().recoverAllocationLock()

    await expect(lstat(paths.temporaryDir)).rejects.toMatchObject({
      code: "ENOENT",
    })
    await expect(lstat(paths.bundleDir)).rejects.toMatchObject({
      code: "ENOENT",
    })
    expect(tools.calls).toEqual([])
  })

  it("recovers a marker-complete transaction that crashed before final rename", async () => {
    const paths = transactionPaths()
    await mkdir(paths.temporaryDir)
    await writeFile(
      path.join(paths.temporaryDir, ".peephole-sandbox.json"),
      JSON.stringify(markerFor(paths)),
    )

    await manager().recoverAllocationLock()

    await expect(lstat(paths.temporaryDir)).rejects.toMatchObject({
      code: "ENOENT",
    })
    await expect(lstat(paths.bundleDir)).rejects.toMatchObject({
      code: "ENOENT",
    })
    expect(tools.calls).toEqual([])
  })

  it("reaps a valid marker-bearing final bundle left after atomic rename", async () => {
    const paths = transactionPaths()
    await mkdir(paths.bundleDir)
    await writeFile(
      path.join(paths.bundleDir, ".peephole-sandbox.json"),
      JSON.stringify(markerFor(paths)),
    )
    const disks = manager()
    const reaper = new GVisorOrphanReaper({
      diskManager: disks,
      processRunner: tools,
    })

    await expect(reaper.reapAll()).resolves.toEqual([
      path.basename(paths.bundleDir),
    ])
    await expect(lstat(paths.bundleDir)).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("does not remove unrelated hidden directories during transaction recovery", async () => {
    const unrelated = path.join(bundlesRootDir, ".operator-state")
    const nearMatch = path.join(
      bundlesRootDir,
      `.peephole-allocating-${"a".repeat(32)}-not-random`,
    )
    await mkdir(unrelated)
    await mkdir(nearMatch)

    await manager().recoverAllocationLock()

    await expect(lstat(unrelated)).resolves.toMatchObject({})
    await expect(lstat(nearMatch)).resolves.toMatchObject({})
  })

  it("fails closed without following or removing a temporary allocation symlink", async () => {
    const paths = transactionPaths()
    const target = path.join(bundlesRootDir, "operator-owned")
    await mkdir(target)
    await writeFile(path.join(target, "keep"), "safe")
    await symlink(target, paths.temporaryDir, "junction")

    await expect(manager().recoverAllocationLock()).rejects.toThrow(
      /not an ordinary directory/,
    )
    await expect(readFile(path.join(target, "keep"), "utf8")).resolves.toBe(
      "safe",
    )
    expect((await lstat(paths.temporaryDir)).isSymbolicLink()).toBe(true)
  })

  it("publishes a valid final marker atomically before image allocation", async () => {
    const syncedDirectories: string[] = []
    const disks = manager(Number.MAX_SAFE_INTEGER, {
      syncDirectory: async (candidate) => {
        syncedDirectories.push(candidate)
      },
    })
    tools.onFallocate = async (imagePath) => {
      const bundleDir = path.dirname(imagePath)
      const marker = JSON.parse(
        await readFile(path.join(bundleDir, ".peephole-sandbox.json"), "utf8"),
      )
      expect(marker.bundlePath).toBe(bundleDir)
      expect(marker.imagePath).toBe(imagePath)
      expect(
        (await readdirNames(bundlesRootDir)).filter((name) =>
          name.startsWith(".peephole-allocating-"),
        ),
      ).toEqual([])
      expect(path.basename(syncedDirectories[0] ?? "")).toMatch(
        /^\.peephole-allocating-[a-f\d]{32}-[a-f\d]{32}$/,
      )
      expect(syncedDirectories[1]).toBe(bundlesRootDir)
    }

    const allocation = await disks.createAllocation({ expectedOutsideBytes: 0 })

    expect(await disks.readOwnedAllocation(allocation.bundleDir)).toEqual(
      allocation,
    )
  })

  it("preserves a live allocator transaction instead of recovering it", async () => {
    const paths = transactionPaths()
    const lockDir = path.join(bundlesRootDir, ".peephole-disk-allocation.lock")
    await mkdir(paths.temporaryDir)
    await mkdir(lockDir)
    await writeFile(
      path.join(lockDir, "owner.json"),
      JSON.stringify({
        version: 1,
        pid: 4242,
        bootId: "boot-test",
        createdAt: new Date(0).toISOString(),
      }),
    )
    let clockRead = 0

    await expect(
      manager(Number.MAX_SAFE_INTEGER, {
        processExists: () => true,
        now: () => new Date(clockRead++ === 0 ? 0 : 20_000),
      }).recoverAllocationLock(),
    ).rejects.toThrow(/Timed out waiting/)
    await expect(lstat(paths.temporaryDir)).resolves.toMatchObject({})
  })

  describe("allocation admission versus concurrent destruction", () => {
    /** A removal that deletes the ownership marker first and then waits, which is the
     * state a recursive rm passes through (marker gone, directory still present). */
    function pausedRemoval() {
      let markerRemoved!: () => void
      let release!: () => void
      const reached = new Promise<void>((resolve) => (markerRemoved = resolve))
      const gate = new Promise<void>((resolve) => (release = resolve))
      const removeDirectory = async (candidate: string) => {
        await rm(path.join(candidate, ".peephole-sandbox.json"))
        markerRemoved()
        await gate
        await rm(candidate, { recursive: true, force: false })
      }
      return { removeDirectory, reached, release }
    }

    it("admits a new allocation while another bundle is half-removed", async () => {
      const paused = pausedRemoval()
      const disks = manager(Number.MAX_SAFE_INTEGER, {
        removeDirectory: paused.removeDirectory,
      })
      const first = await disks.createAllocation({ expectedOutsideBytes: 10 })
      const destroying = disks.destroyAllocation(first)
      await paused.reached

      const second = await disks
        .createAllocation({ expectedOutsideBytes: 10 })
        .then(
          (value) => ({ value }),
          (error: unknown) => ({ error }),
        )
      paused.release()
      await destroying

      expect(second).not.toHaveProperty("error")
      const remaining = await disks.listOwnedAllocations()
      expect(remaining.map((entry) => entry.bundleDir)).toEqual([
        (second as { value: { bundleDir: string } }).value.bundleDir,
      ])
    })

    itOnLinux(
      "lets startup recovery and a normal destroy remove the same retired bundle concurrently",
      async () => {
        let markerRemoved!: () => void
        let release!: () => void
        const reached = new Promise<void>(
          (resolve) => (markerRemoved = resolve),
        )
        const gate = new Promise<void>((resolve) => (release = resolve))
        const destroyer = manager(Number.MAX_SAFE_INTEGER, {
          removeDirectory: async (candidate) => {
            // Half-way through the real removal: the first entries are gone.
            await rm(path.join(candidate, ".peephole-sandbox.json"))
            markerRemoved()
            await gate
            await removeDirectoryRecursively(candidate)
          },
        })
        const recoverer = manager()
        const target = await destroyer.createAllocation({
          expectedOutsideBytes: 1,
        })
        const destroying = destroyer.destroyAllocation(target)
        await reached

        const recovery = await recoverer.recoverAllocationLock().then(
          () => ({ ok: true }),
          (error: unknown) => ({ error }),
        )
        release()
        const destroyed = await destroying.then(
          () => ({ ok: true }),
          (error: unknown) => ({ error }),
        )

        expect(recovery).not.toHaveProperty("error")
        expect(destroyed).not.toHaveProperty("error")
        expect(
          (await readdirNames(bundlesRootDir)).filter(
            (name) =>
              name.includes("peephole-destroying") ||
              name.startsWith("peephole-"),
          ),
        ).toEqual([])
      },
    )

    it("lets the reaper list allocations while another bundle is half-removed", async () => {
      const paused = pausedRemoval()
      const disks = manager(Number.MAX_SAFE_INTEGER, {
        removeDirectory: paused.removeDirectory,
      })
      const first = await disks.createAllocation({ expectedOutsideBytes: 10 })
      const keep = await disks.createAllocation({ expectedOutsideBytes: 10 })
      const destroying = disks.destroyAllocation(first)
      await paused.reached

      const listed = await disks.listOwnedAllocations().then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      )
      paused.release()
      await destroying

      expect(listed).not.toHaveProperty("error")
      expect(
        (listed as { value: Array<{ bundleDir: string }> }).value.map(
          (entry) => entry.bundleDir,
        ),
      ).toEqual([keep.bundleDir])
    })

    itOnLinux(
      "releases a bundle exactly once when two callers destroy it concurrently",
      async () => {
        const disks = manager()
        const target = await disks.createAllocation({
          expectedOutsideBytes: 10,
        })
        const results = await Promise.allSettled([
          disks.destroyAllocation(target),
          disks.destroyAllocation(target),
        ])
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1)
        expect(results.filter((r) => r.status === "rejected")).toHaveLength(1)
        expect(await disks.listOwnedAllocations()).toEqual([])
        expect(
          (await readdirNames(bundlesRootDir)).filter((name) =>
            name.startsWith("peephole-"),
          ),
        ).toEqual([])
        await expect(disks.destroyAllocation(target)).rejects.toThrow()
      },
    )

    itOnLinux(
      "does not admit beyond capacity when admissions race each other and a destroy",
      async () => {
        const outsideBytes = 10
        const available = 3 * MIN_SANDBOX_DISK_LIMIT_BYTES + outsideBytes
        const disks = manager(available)
        const old = await disks.createAllocation({ expectedOutsideBytes: 1 })
        // Capacity for exactly one live allocation once `old` is gone.
        const outcomes = await Promise.allSettled([
          disks.destroyAllocation(old),
          disks.createAllocation({ expectedOutsideBytes: outsideBytes }),
          disks.createAllocation({ expectedOutsideBytes: outsideBytes }),
          disks.createAllocation({ expectedOutsideBytes: outsideBytes }),
        ])
        const admitted = outcomes
          .slice(1)
          .filter((outcome) => outcome.status === "fulfilled")
        expect(admitted.length).toBeGreaterThanOrEqual(0)
        expect(admitted.length).toBeLessThanOrEqual(1)
        for (const outcome of outcomes.slice(1)) {
          if (outcome.status === "rejected") {
            expect(String(outcome.reason)).toMatch(
              /Insufficient host disk space/,
            )
          }
        }
        expect(await disks.listOwnedAllocations()).toHaveLength(admitted.length)
      },
    )

    it("keeps the bundle intact and retryable when the allocation lock cannot be taken", async () => {
      const disks = manager(Number.MAX_SAFE_INTEGER, {
        processExists: () => true,
      })
      const target = await disks.createAllocation({ expectedOutsideBytes: 10 })
      const lockDir = path.join(
        bundlesRootDir,
        ".peephole-disk-allocation.lock",
      )
      await mkdir(lockDir)
      await writeFile(
        path.join(lockDir, "owner.json"),
        JSON.stringify({
          version: 1,
          pid: 4242,
          bootId: "boot-test",
          createdAt: new Date(0).toISOString(),
        }),
      )
      let reads = 0
      const blocked = manager(Number.MAX_SAFE_INTEGER, {
        processExists: () => true,
        now: () => new Date(reads++ === 0 ? 0 : 20_000),
      })
      await expect(blocked.destroyAllocation(target)).rejects.toThrow(
        /Timed out waiting/,
      )
      await expect(lstat(target.bundleDir)).resolves.toMatchObject({})
      await expect(
        readFile(path.join(target.bundleDir, ".peephole-sandbox.json"), "utf8"),
      ).resolves.toContain(target.allocationId)

      await rm(lockDir, { recursive: true })
      await disks.destroyAllocation(target)
      expect(await disks.listOwnedAllocations()).toEqual([])
    })

    it("surfaces a real removal error, leaves admission unblocked and finishes the removal at recovery", async () => {
      let failing = true
      const disks = manager(Number.MAX_SAFE_INTEGER, {
        removeDirectory: async (candidate) => {
          if (failing) {
            await rm(path.join(candidate, ".peephole-sandbox.json"))
            throw Object.assign(new Error("EIO: injected"), { code: "EIO" })
          }
          await rm(candidate, { recursive: true, force: false })
        },
      })
      const doomed = await disks.createAllocation({ expectedOutsideBytes: 10 })
      await expect(disks.destroyAllocation(doomed)).rejects.toThrow(/EIO/)

      const retired = path.join(
        bundlesRootDir,
        `.peephole-destroying-${doomed.allocationId}`,
      )
      await expect(lstat(retired)).resolves.toMatchObject({})
      // The failed removal no longer poisons admission or the reaper's listing.
      expect(await disks.listOwnedAllocations()).toEqual([])
      const next = await disks.createAllocation({ expectedOutsideBytes: 10 })
      expect(await disks.listOwnedAllocations()).toHaveLength(1)

      failing = false
      await disks.recoverAllocationLock()
      await expect(lstat(retired)).rejects.toMatchObject({ code: "ENOENT" })
      await expect(lstat(next.bundleDir)).resolves.toMatchObject({})
    })

    describe("periodic sweep of retired allocations (no restart needed)", () => {
      const failOnce = () => {
        const state = { failing: true, attempts: 0 }
        const removeDirectory = async (candidate: string) => {
          state.attempts += 1
          if (state.failing) {
            await rm(path.join(candidate, ".peephole-sandbox.json"), {
              force: true,
            })
            throw Object.assign(new Error("EIO: injected"), { code: "EIO" })
          }
          await rm(candidate, { recursive: true, force: false })
        }
        return { state, removeDirectory }
      }

      it("retries a failed removal on every sweep and succeeds once the cause is gone", async () => {
        const { state, removeDirectory } = failOnce()
        const disks = manager(Number.MAX_SAFE_INTEGER, { removeDirectory })
        const doomed = await disks.createAllocation({
          expectedOutsideBytes: 10,
        })
        await expect(disks.destroyAllocation(doomed)).rejects.toThrow(/EIO/)
        const retired = path.join(
          bundlesRootDir,
          `.peephole-destroying-${doomed.allocationId}`,
        )

        // still failing: visible every time, nothing removed, nothing unsafe done
        await expect(disks.reapRetiredAllocations()).rejects.toThrow(/EIO/)
        await expect(disks.reapRetiredAllocations()).rejects.toThrow(/EIO/)
        await expect(lstat(retired)).resolves.toMatchObject({})
        expect(state.attempts).toBe(3)

        state.failing = false
        await expect(disks.reapRetiredAllocations()).resolves.toBe(1)
        await expect(lstat(retired)).rejects.toMatchObject({ code: "ENOENT" })
        await expect(disks.reapRetiredAllocations()).resolves.toBe(0)
      })

      it("keeps going past an unsafe retired entry and leaves it untouched", async () => {
        const { state, removeDirectory } = failOnce()
        state.failing = false
        const disks = manager(Number.MAX_SAFE_INTEGER, { removeDirectory })
        const target = path.join(bundlesRootDir, "operator-owned")
        await mkdir(target)
        await writeFile(path.join(target, "keep"), "safe")
        await symlink(
          target,
          path.join(bundlesRootDir, `.peephole-destroying-${"c".repeat(32)}`),
          "junction",
        )
        const doomed = await disks.createAllocation({
          expectedOutsideBytes: 10,
        })
        const retired = path.join(
          bundlesRootDir,
          `.peephole-destroying-${doomed.allocationId}`,
        )
        await rename(doomed.bundleDir, retired)

        await expect(disks.reapRetiredAllocations()).rejects.toThrow(
          /not an ordinary directory/,
        )
        await expect(lstat(retired)).rejects.toMatchObject({ code: "ENOENT" })
        await expect(readFile(path.join(target, "keep"), "utf8")).resolves.toBe(
          "safe",
        )
      })

      it("does not hold the allocation lock while a slow removal runs", async () => {
        let removalStarted!: () => void
        let finishRemoval!: () => void
        const started = new Promise<void>((r) => (removalStarted = r))
        const gate = new Promise<void>((r) => (finishRemoval = r))
        let blocking = false
        const disks = manager(Number.MAX_SAFE_INTEGER, {
          removeDirectory: async (candidate) => {
            if (!blocking) {
              await rm(path.join(candidate, ".peephole-sandbox.json"), {
                force: true,
              })
              throw Object.assign(new Error("EIO: injected"), { code: "EIO" })
            }
            removalStarted()
            await gate
            await rm(candidate, { recursive: true, force: false })
          },
        })
        const doomed = await disks.createAllocation({
          expectedOutsideBytes: 10,
        })
        await expect(disks.destroyAllocation(doomed)).rejects.toThrow(/EIO/)
        blocking = true

        const sweep = disks.reapRetiredAllocations()
        await started // the slow removal is running now
        // New work must be admitted (this needs the allocation lock) while it runs.
        const admitted = await Promise.race([
          disks.createAllocation({ expectedOutsideBytes: 10 }),
          new Promise<"blocked">((r) => setTimeout(() => r("blocked"), 3_000)),
        ])
        expect(admitted).not.toBe("blocked")
        finishRemoval()
        await expect(sweep).resolves.toBe(1)
      })

      it("leaves a bundle alone while destroyAllocation in this process is removing it", async () => {
        let markerRemoved!: () => void
        let release!: () => void
        const reached = new Promise<void>((r) => (markerRemoved = r))
        const gate = new Promise<void>((r) => (release = r))
        const calls: string[] = []
        const disks = manager(Number.MAX_SAFE_INTEGER, {
          removeDirectory: async (candidate) => {
            calls.push(candidate)
            await rm(path.join(candidate, ".peephole-sandbox.json"), {
              force: true,
            })
            markerRemoved()
            await gate
            await rm(candidate, { recursive: true, force: true })
          },
        })
        const doomed = await disks.createAllocation({
          expectedOutsideBytes: 10,
        })
        const destroying = disks.destroyAllocation(doomed)
        await reached
        await expect(disks.reapRetiredAllocations()).resolves.toBe(0)
        expect(calls).toHaveLength(1) // only the destroyer's own removal
        release()
        await destroying
        await expect(disks.reapRetiredAllocations()).resolves.toBe(0)
      })

      it("keeps every ownership, mount and loop-device proof: a retired bundle with an attached loop device is neither removed nor does it stop the others", async () => {
        const removed: string[] = []
        const disks = manager(Number.MAX_SAFE_INTEGER, {
          removeDirectory: async (candidate) => {
            removed.push(candidate)
            await rm(candidate, { recursive: true, force: true })
          },
        })
        const busy = path.join(
          bundlesRootDir,
          `.peephole-destroying-${"d".repeat(32)}`,
        )
        await mkdir(busy)
        await writeFile(path.join(busy, "workspace.img"), "")
        tools.loop = {
          name: "/dev/loop7",
          backingFile: path.join(busy, "workspace.img"),
        }
        const fine = path.join(
          bundlesRootDir,
          `.peephole-destroying-${"e".repeat(32)}`,
        )
        await mkdir(fine)
        await writeFile(path.join(fine, "workspace.img"), "")

        await expect(disks.reapRetiredAllocations()).rejects.toThrow(
          /loop device/,
        )
        await expect(lstat(busy)).resolves.toMatchObject({})
        await expect(lstat(fine)).rejects.toMatchObject({ code: "ENOENT" })
        expect(removed).toEqual([fine])
      })

      it("does not touch live allocations or transaction temporaries, and is a no-op without a root", async () => {
        const disks = manager()
        const live = await disks.createAllocation({ expectedOutsideBytes: 10 })
        const temporary = path.join(
          bundlesRootDir,
          `.peephole-allocating-${"a".repeat(32)}-${"b".repeat(32)}`,
        )
        await mkdir(temporary)
        await expect(disks.reapRetiredAllocations()).resolves.toBe(0)
        await expect(lstat(live.bundleDir)).resolves.toMatchObject({})
        await expect(lstat(temporary)).resolves.toMatchObject({})
        await rm(bundlesRootDir, { recursive: true, force: true })
        await expect(manager().reapRetiredAllocations()).resolves.toBe(0)
      })
    })

    describe("hasAdmissionHeadroom (readiness)", () => {
      const need =
        MIN_SANDBOX_DISK_LIMIT_BYTES + 2 * MIN_SANDBOX_DISK_LIMIT_BYTES

      it("answers with the allocator's own rule: hard limit + host reserve + live reservations", async () => {
        const plenty = manager(need + 1_000)
        await expect(plenty.hasAdmissionHeadroom()).resolves.toBe(true)
        const exact = manager(need)
        await expect(exact.hasAdmissionHeadroom()).resolves.toBe(true)
        const short = manager(need - 1)
        await expect(short.hasAdmissionHeadroom()).resolves.toBe(false)
        // and it agrees with what createAllocation() would do
        await expect(
          short.createAllocation({ expectedOutsideBytes: 0 }),
        ).rejects.toThrow()
        await expect(
          exact.createAllocation({ expectedOutsideBytes: 0 }),
        ).resolves.toBeDefined()
      })

      it("counts the bytes a real job will keep outside its image, as createAllocation does", async () => {
        // Regression: readiness used 0 and said "ready" while the allocator,
        // asked for a real job's expectedOutsideBytes, would refuse.
        const disks = manager(need + 999)
        await expect(disks.hasAdmissionHeadroom(1_000)).resolves.toBe(false)
        await expect(
          disks.createAllocation({ expectedOutsideBytes: 1_000 }),
        ).rejects.toThrow()
        const enough = manager(need + 1_000)
        await expect(enough.hasAdmissionHeadroom(1_000)).resolves.toBe(true)
        await expect(
          enough.createAllocation({ expectedOutsideBytes: 1_000 }),
        ).resolves.toBeDefined()
        await expect(enough.hasAdmissionHeadroom(-1)).resolves.toBe(false)
      })

      it("counts the bytes already reserved by live bundles", async () => {
        let free = need + 100
        const disks = manager(0, {
          statFilesystem: async () => ({ bavail: free, bsize: 1, ffree: 1000 }),
        })
        await expect(disks.hasAdmissionHeadroom()).resolves.toBe(true)
        await disks.createAllocation({ expectedOutsideBytes: 80 })
        free = need + 79 // live bundles still reserve 80 bytes outside their image
        await expect(disks.hasAdmissionHeadroom()).resolves.toBe(false)
        free = need + 80
        await expect(disks.hasAdmissionHeadroom()).resolves.toBe(true)
      })

      it("fails closed on a corrupt live bundle, a missing root, and never throws", async () => {
        const disks = manager(Number.MAX_SAFE_INTEGER)
        const live = await disks.createAllocation({ expectedOutsideBytes: 10 })
        await expect(disks.hasAdmissionHeadroom()).resolves.toBe(true)
        await rm(path.join(live.bundleDir, ".peephole-sandbox.json"))
        await expect(disks.hasAdmissionHeadroom()).resolves.toBe(false)
        await rm(bundlesRootDir, { recursive: true, force: true })
        await expect(
          manager(Number.MAX_SAFE_INTEGER).hasAdmissionHeadroom(),
        ).resolves.toBe(false)
      })

      it("does not create, lock or modify anything", async () => {
        const disks = manager(Number.MAX_SAFE_INTEGER)
        const live = await disks.createAllocation({ expectedOutsideBytes: 10 })
        const before = (await readdirNames(bundlesRootDir)).sort()
        await disks.hasAdmissionHeadroom()
        expect((await readdirNames(bundlesRootDir)).sort()).toEqual(before)
        await expect(lstat(live.bundleDir)).resolves.toMatchObject({})
      })
    })

    it("still fails closed on a corrupt live bundle while another one is retired", async () => {
      const disks = manager()
      const live = await disks.createAllocation({ expectedOutsideBytes: 10 })
      const gone = await disks.createAllocation({ expectedOutsideBytes: 10 })
      await rm(path.join(live.bundleDir, ".peephole-sandbox.json"))
      await disks.destroyAllocation(gone).catch(() => undefined)
      await expect(disks.listOwnedAllocations()).rejects.toThrow()
      await expect(
        disks.createAllocation({ expectedOutsideBytes: 10 }),
      ).rejects.toThrow()
    })

    it("does not follow or remove a retired-allocation symlink during recovery", async () => {
      const target = path.join(bundlesRootDir, "operator-owned")
      await mkdir(target)
      await writeFile(path.join(target, "keep"), "safe")
      const link = path.join(
        bundlesRootDir,
        `.peephole-destroying-${"c".repeat(32)}`,
      )
      await symlink(target, link, "junction")
      await expect(manager().recoverAllocationLock()).rejects.toThrow(
        /not an ordinary directory/,
      )
      await expect(readFile(path.join(target, "keep"), "utf8")).resolves.toBe(
        "safe",
      )
    })

    it("refuses to remove a retired allocation that still has a loop device attached", async () => {
      const disks = manager()
      const stale = path.join(
        bundlesRootDir,
        `.peephole-destroying-${"d".repeat(32)}`,
      )
      await mkdir(stale)
      await writeFile(path.join(stale, "workspace.img"), "")
      tools.loop = {
        name: "/dev/loop7",
        backingFile: path.join(stale, "workspace.img"),
      }
      await expect(disks.recoverAllocationLock()).rejects.toThrow(/loop device/)
      await expect(lstat(stale)).resolves.toMatchObject({})
    })
  })

  describe("readAllocationReservation (read-only reading for metrics)", () => {
    const hard = MIN_SANDBOX_DISK_LIMIT_BYTES
    const reserve = 2 * MIN_SANDBOX_DISK_LIMIT_BYTES

    it("reads an empty bundles root as real zeros and the free bytes, without creating anything", async () => {
      await rm(bundlesRootDir, { recursive: true, force: true })
      // a missing root is an error (unknown), not a root that gets made
      await expect(manager(1234).readAllocationReservation()).rejects.toThrow()
      await expect(lstat(bundlesRootDir)).rejects.toMatchObject({
        code: "ENOENT",
      })
      await mkdir(bundlesRootDir, { mode: 0o700 })
      expect(await manager(1234).readAllocationReservation()).toEqual({
        allocations: 0,
        reservedOutsideBytes: 0,
        freeBytes: 1234,
      })
    })

    it("counts owned allocations and adds up their marker reservations, following updates and destruction", async () => {
      const disks = manager()
      const first = await disks.createAllocation({ expectedOutsideBytes: 10 })
      const second = await disks.createAllocation({ expectedOutsideBytes: 25 })
      expect(await disks.readAllocationReservation()).toMatchObject({
        allocations: 2,
        reservedOutsideBytes: 35,
      })
      await disks.updateReservedOutsideBytes(first, 4)
      expect(await disks.readAllocationReservation()).toMatchObject({
        allocations: 2,
        reservedOutsideBytes: 29,
      })
      await disks.destroyAllocation(second)
      expect(await disks.readAllocationReservation()).toMatchObject({
        allocations: 1,
        reservedOutsideBytes: 4,
      })
    })

    it("is exactly the reservation the admission rule adds: the boundary of createAllocation and hasAdmissionHeadroom moves with it", async () => {
      const seed = manager()
      await seed.createAllocation({ expectedOutsideBytes: 10 })
      await seed.createAllocation({ expectedOutsideBytes: 25 })
      const { reservedOutsideBytes } = await seed.readAllocationReservation()
      const outside = 7
      const required = hard + reserve + outside + reservedOutsideBytes
      expect(await manager(required).hasAdmissionHeadroom(outside)).toBe(true)
      expect(await manager(required - 1).hasAdmissionHeadroom(outside)).toBe(
        false,
      )
      await expect(
        manager(required - 1).createAllocation({
          expectedOutsideBytes: outside,
        }),
      ).rejects.toThrow(/Insufficient host disk space/)
      // and what it reports as free is what that rule compares against
      expect(
        (await manager(required).readAllocationReservation()).freeBytes,
      ).toBe(required)
    })

    it("ignores directories that are not owned allocations (retired, in construction)", async () => {
      const disks = manager()
      await disks.createAllocation({ expectedOutsideBytes: 10 })
      await mkdir(
        path.join(bundlesRootDir, `.peephole-destroying-${"c".repeat(32)}`),
      )
      await mkdir(
        path.join(
          bundlesRootDir,
          `.peephole-allocating-${"d".repeat(32)}-${"e".repeat(32)}`,
        ),
      )
      expect(await disks.readAllocationReservation()).toMatchObject({
        allocations: 1,
        reservedOutsideBytes: 10,
      })
    })

    it("changes nothing: the directory listing is identical, no lock is left, no host tool runs", async () => {
      const disks = manager()
      await disks.createAllocation({ expectedOutsideBytes: 10 })
      const before = (await readdirNames(bundlesRootDir)).sort()
      const callsBefore = tools.calls.length
      for (let i = 0; i < 5; i += 1) await disks.readAllocationReservation()
      expect((await readdirNames(bundlesRootDir)).sort()).toEqual(before)
      expect(tools.calls.length).toBe(callsBefore)
    })

    it("an unreadable part is an error, never a zero: corrupt marker, bad capacity, failing statfs", async () => {
      const disks = manager()
      const allocation = await disks.createAllocation({
        expectedOutsideBytes: 10,
      })
      await writeFile(
        path.join(allocation.bundleDir, ".peephole-sandbox.json"),
        "{",
      )
      // a marker that cannot be parsed must not be summed as 0
      await expect(manager().readAllocationReservation()).rejects.toThrow()
      await rm(bundlesRootDir, { recursive: true, force: true })
      await mkdir(bundlesRootDir, { mode: 0o700 })
      await expect(
        manager(Number.NaN).readAllocationReservation(),
      ).rejects.toThrow()
      await expect(
        manager(0, {
          statFilesystem: async () => {
            throw new Error("statfs failed")
          },
        }).readAllocationReservation(),
      ).rejects.toThrow("statfs failed")
    })

    it("retries once for a read that raced a create or destroy, and rejects if it persists", async () => {
      let calls = 0
      const flaky = manager(0, {
        statFilesystem: async () => {
          calls += 1
          if (calls === 1) throw new Error("raced")
          return { bavail: 50, bsize: 2, ffree: 1 }
        },
      })
      expect((await flaky.readAllocationReservation()).freeBytes).toBe(100)
      expect(calls).toBe(2)
      let always = 0
      await expect(
        manager(0, {
          statFilesystem: async () => {
            always += 1
            throw new Error("persistent")
          },
        }).readAllocationReservation(),
      ).rejects.toThrow("persistent")
      expect(always).toBe(2)
    })
  })

  describe("a typed error for the host-disk refusal", () => {
    const hard = MIN_SANDBOX_DISK_LIMIT_BYTES
    const reserve = 2 * MIN_SANDBOX_DISK_LIMIT_BYTES

    it("refuses with InsufficientHostDiskSpaceError, with the same message, name and numbers", async () => {
      const required = hard + reserve + 10
      const failure = await manager(required - 1)
        .createAllocation({ expectedOutsideBytes: 10 })
        .catch((error: unknown) => error)
      expect(failure).toBeInstanceOf(InsufficientHostDiskSpaceError)
      expect(isInsufficientHostDiskSpace(failure)).toBe(true)
      const typed = failure as InsufficientHostDiskSpaceError
      expect(typed.availableBytes).toBe(required - 1)
      expect(typed.requiredBytes).toBe(required)
      expect(typed.message).toBe(
        `Insufficient host disk space for a sandbox: ${String(required - 1)} bytes available, ${String(required)} required.`,
      )
      expect(typed.name).toBe("Error") // logs and String(error) are as before
      expect(String(typed)).toMatch(/^Error: Insufficient host disk space/)
      expect(await manager().listOwnedAllocations()).toEqual([])
    })

    it("a bundle's reservation counts toward the refusal, which stays typed", async () => {
      const first = hard + reserve + 10
      const disks = manager(first)
      await disks.createAllocation({ expectedOutsideBytes: 10 })
      const failure = await disks
        .createAllocation({ expectedOutsideBytes: 10 })
        .catch((error: unknown) => error)
      expect(isInsufficientHostDiskSpace(failure)).toBe(true)
    })

    /** A clock that jumps 20 s per reading, so a wait for the allocation lock times out at once. */
    const fastClock = () => {
      let t = Date.now()
      return () => new Date((t += 20_000))
    }

    it("the second check (after the image is allocated) is typed too, and the original error is what the caller gets", async () => {
      let calls = 0
      const failure = await manager(0, {
        now: fastClock(),
        statFilesystem: async () => {
          calls += 1
          // the first (admission) check passes, the check after fallocate does not
          return {
            bavail: calls === 1 ? Number.MAX_SAFE_INTEGER : 1,
            bsize: 1,
            ffree: 10,
          }
        },
      })
        .createAllocation({ expectedOutsideBytes: 10 })
        .catch((error: unknown) => error)
      expect(calls).toBeGreaterThanOrEqual(2)
      expect(isInsufficientHostDiskSpace(failure)).toBe(true)
    })

    it("stays recognisable inside nested aggregates, and only there", () => {
      const typed = new InsufficientHostDiskSpaceError(1, 2)
      expect(
        isInsufficientHostDiskSpace(
          new AggregateError([new Error("a"), typed], "x"),
        ),
      ).toBe(true)
      expect(
        isInsufficientHostDiskSpace(
          new AggregateError([new AggregateError([typed], "inner")], "outer"),
        ),
      ).toBe(true)
      expect(
        isInsufficientHostDiskSpace(
          new AggregateError([new Error("a"), new Error("b")], "x"),
        ),
      ).toBe(false)
    })

    it("is not fooled by text: a plain failure that mentions disk space, or a failed tool, is a general failure", async () => {
      expect(
        isInsufficientHostDiskSpace(
          new Error(
            "Insufficient host disk space for a sandbox: 1 bytes available, 2 required.",
          ),
        ),
      ).toBe(false)
      expect(
        isInsufficientHostDiskSpace(
          new Error("fallocate: No space left on device"),
        ),
      ).toBe(false)
      expect(
        isInsufficientHostDiskSpace(new AggregateError([new Error("x")], "y")),
      ).toBe(false)
      expect(isInsufficientHostDiskSpace(undefined)).toBe(false)
      expect(isInsufficientHostDiskSpace("Insufficient host disk space")).toBe(
        false,
      )
      tools.failCommand = "fallocate"
      const failure = await manager(Number.MAX_SAFE_INTEGER, {
        now: fastClock(),
      })
        .createAllocation({ expectedOutsideBytes: 10 })
        .catch((error: unknown) => error)
      expect(failure).toBeInstanceOf(Error)
      expect(isInsufficientHostDiskSpace(failure)).toBe(false)
    })

    it("refusal conditions did not move: the boundary is still hard + reserve + outside + reserved", async () => {
      const required = hard + reserve + 10
      await expect(
        manager(required).createAllocation({ expectedOutsideBytes: 10 }),
      ).resolves.toBeDefined()
      await expect(
        manager(required - 1).createAllocation({ expectedOutsideBytes: 10 }),
      ).rejects.toThrow(/Insufficient host disk space/)
    })
  })

  describe("a failure after the bundle was published cleans it up under the lock it holds", () => {
    const LOCK = ".peephole-disk-allocation.lock"

    /**
     * Each reading of this clock is 20 s later than the last, so a wait for the
     * allocation lock reaches its 10 s deadline at once. The old code waited for
     * a lock it held itself; with this clock that wait fails immediately and
     * deterministically instead of after 10 real seconds. The fixed code never
     * waits, so the clock cannot affect it.
     */
    const fastClock = () => {
      let t = Date.now()
      return () => new Date((t += 20_000))
    }
    /** The first admission check passes, every later one (the one after fallocate) fails. */
    const failsAfterFallocate = () => {
      let calls = 0
      return async () => {
        calls += 1
        return {
          bavail: calls === 1 ? Number.MAX_SAFE_INTEGER : 1,
          bsize: 1,
          ffree: 10,
        }
      }
    }
    const names = async () => (await readdirNames(bundlesRootDir)).sort()

    it("host disk short after fallocate: the original typed error comes back, and nothing is left behind", async () => {
      const disks = manager(0, {
        now: fastClock(),
        statFilesystem: failsAfterFallocate(),
      })
      const failure = await disks
        .createAllocation({ expectedOutsideBytes: 10 })
        .catch((error: unknown) => error)
      // old code: an AggregateError whose second member is the lock timeout, and a bundle still on disk
      expect(failure).toBeInstanceOf(InsufficientHostDiskSpaceError)
      expect(failure).not.toBeInstanceOf(AggregateError)
      expect(await names()).toEqual([]) // no bundle, no retired bundle, no temporary directory, no lock
      expect(await manager().listOwnedAllocations()).toEqual([])
    })

    it("the same through a fallocate that fails, and a directory sync that fails after publication", async () => {
      tools.failCommand = "fallocate"
      const viaTool = await manager(Number.MAX_SAFE_INTEGER, {
        now: fastClock(),
      })
        .createAllocation({ expectedOutsideBytes: 10 })
        .catch((error: unknown) => error)
      expect(viaTool).toBeInstanceOf(Error)
      expect(viaTool).not.toBeInstanceOf(AggregateError)
      expect(String((viaTool as Error).message)).toMatch(/fallocate/)
      expect(await names()).toEqual([])

      tools.failCommand = null
      let syncs = 0
      const syncFailure = new Error("disk sync failed")
      const viaSync = await manager(Number.MAX_SAFE_INTEGER, {
        now: fastClock(),
        syncDirectory: async (candidate) => {
          syncs += 1
          // the sync of the bundles root that follows publication; cleanup syncs must still work
          if (syncs === 2 && candidate === bundlesRootDir) throw syncFailure
        },
      })
        .createAllocation({ expectedOutsideBytes: 10 })
        .catch((error: unknown) => error)
      expect(viaSync).toBe(syncFailure)
      expect(await names()).toEqual([])
    })

    it("a failure before publication is still cleaned up as before (nothing was published, nothing to retire)", async () => {
      const disks = manager(0, {
        now: fastClock(),
        statFilesystem: async () => ({ bavail: 1, bsize: 1, ffree: 1 }),
      })
      await expect(
        disks.createAllocation({ expectedOutsideBytes: 10 }),
      ).rejects.toBeInstanceOf(InsufficientHostDiskSpaceError)
      expect(await names()).toEqual([])
    })

    it("does not call destroyAllocation, which would take the lock again", async () => {
      const disks = manager(0, {
        now: fastClock(),
        statFilesystem: failsAfterFallocate(),
      })
      let called = 0
      const original = disks.destroyAllocation.bind(disks)
      disks.destroyAllocation = async (allocation) => {
        called += 1
        return original(allocation)
      }
      await disks
        .createAllocation({ expectedOutsideBytes: 10 })
        .catch(() => undefined)
      expect(called).toBe(0)
    })

    it("the slow recursive removal runs after the lock is released, on a bundle that is already retired and no longer reserved", async () => {
      const seen: Array<{
        lock: boolean
        retiredName: string
        owned: number
        reserved: number
      }> = []
      const reader = manager()
      const disks = manager(0, {
        now: fastClock(),
        statFilesystem: failsAfterFallocate(),
        removeDirectory: async (candidate) => {
          const lock = await lstat(path.join(bundlesRootDir, LOCK)).then(
            () => true,
            () => false,
          )
          const reading = await reader.readAllocationReservation()
          seen.push({
            lock,
            retiredName: path.basename(candidate),
            owned: reading.allocations,
            reserved: reading.reservedOutsideBytes,
          })
          await removeDirectoryRecursively(candidate)
        },
      })
      // another bundle stays alive: only the failed one may release its reservation
      const keep = await manager().createAllocation({
        expectedOutsideBytes: 25,
      })
      await disks
        .createAllocation({ expectedOutsideBytes: 10 })
        .catch(() => undefined)
      expect(seen).toHaveLength(1)
      expect(seen[0]?.lock).toBe(false)
      expect(seen[0]?.retiredName).toMatch(
        /^\.peephole-destroying-[a-f\d]{32}$/,
      )
      expect(seen[0]?.owned).toBe(1)
      expect(seen[0]?.reserved).toBe(25)
      expect(await manager().readOwnedAllocation(keep.bundleDir)).toEqual(keep)
    })

    it("if the cleanup itself fails the original error and the cleanup error are both kept", async () => {
      const removal = new Error("recursive removal failed")
      const disks = manager(0, {
        now: fastClock(),
        statFilesystem: failsAfterFallocate(),
        removeDirectory: async () => {
          throw removal
        },
      })
      const failure = await disks
        .createAllocation({ expectedOutsideBytes: 10 })
        .catch((e: unknown) => e)
      expect(failure).toBeInstanceOf(AggregateError)
      const members = (failure as AggregateError).errors
      expect(members[0]).toBeInstanceOf(InsufficientHostDiskSpaceError)
      expect(members[1]).toBe(removal)
      expect(isInsufficientHostDiskSpace(failure)).toBe(true)
      // the bundle was retired (it no longer counts as an allocation or a reservation) and is left for the sweep
      const left = await names()
      expect(
        left.filter((n) => n.startsWith(".peephole-destroying-")),
      ).toHaveLength(1)
      expect(left.some((n) => /^peephole-[a-f\d]{32}$/.test(n))).toBe(false)
      expect(await manager().readAllocationReservation()).toMatchObject({
        allocations: 0,
        reservedOutsideBytes: 0,
      })
      // the periodic sweep (#89) finishes the removal, as for any retired bundle
      expect(await manager().reapRetiredAllocations()).toBe(1)
      expect(await names()).toEqual([])
    })

    it("if the workspace safety proof fails the bundle is kept, still reserved, and both errors are kept", async () => {
      tools.findmntError = true // the mount proof cannot be made
      const disks = manager(0, {
        now: fastClock(),
        statFilesystem: failsAfterFallocate(),
      })
      const failure = await disks
        .createAllocation({ expectedOutsideBytes: 10 })
        .catch((e: unknown) => e)
      expect(failure).toBeInstanceOf(AggregateError)
      expect((failure as AggregateError).errors[0]).toBeInstanceOf(
        InsufficientHostDiskSpaceError,
      )
      expect((failure as AggregateError).errors).toHaveLength(2)
      // fail closed: nothing was retired or removed, and the reservation is still held
      expect(await manager().readAllocationReservation()).toMatchObject({
        allocations: 1,
        reservedOutsideBytes: 10,
      })
      expect(
        (await names()).some((n) => n.startsWith(".peephole-destroying-")),
      ).toBe(false)
      tools.findmntError = false
      const [kept] = await manager().listOwnedAllocations()
      await manager().destroyAllocation(kept as SandboxDiskAllocation)
      expect(await names()).toEqual([])
    })

    it("a destroy of an allocation that was created normally behaves as before", async () => {
      const disks = manager()
      const allocation = await disks.createAllocation({
        expectedOutsideBytes: 10,
      })
      await disks.destroyAllocation(allocation)
      expect(await names()).toEqual([])
      await expect(disks.destroyAllocation(allocation)).rejects.toThrow()
    })

    itOnLinux(
      "while the failed allocation's bundle is being removed, a competing allocation and a reaper are not blocked by it",
      async () => {
        let release!: () => void
        const gate = new Promise<void>((resolve) => (release = resolve))
        let removing = false
        const failing = manager(0, {
          now: fastClock(),
          statFilesystem: failsAfterFallocate(),
          removeDirectory: async (candidate) => {
            removing = true
            await gate
            await removeDirectoryRecursively(candidate)
          },
        })
        const failed = failing
          .createAllocation({ expectedOutsideBytes: 10 })
          .catch((e: unknown) => e)
        for (let i = 0; i < 200 && !removing; i += 1)
          await new Promise((r) => setTimeout(r, 10))
        expect(removing).toBe(true)
        // the removal is stuck; the lock is free, so others proceed (they would time out if the removal held it)
        const competitor = await manager(Number.MAX_SAFE_INTEGER, {
          processExists: (pid) => pid === process.pid,
        }).createAllocation({ expectedOutsideBytes: 5 })
        expect(await failing.reapRetiredAllocations()).toBe(0) // the in-flight removal is skipped, not raced
        release()
        expect(await failed).toBeInstanceOf(InsufficientHostDiskSpaceError)
        expect(
          await manager().readOwnedAllocation(competitor.bundleDir),
        ).toEqual(competitor)
        expect(await names()).toEqual([path.basename(competitor.bundleDir)])
      },
    )
  })

  describe("readAdmissionHeadroom (the admission decision where unknown stays unknown)", () => {
    const hard = MIN_SANDBOX_DISK_LIMIT_BYTES
    const reserve = 2 * MIN_SANDBOX_DISK_LIMIT_BYTES

    it("answers exactly what hasAdmissionHeadroom answers whenever it can read, on both sides of the boundary and with reservations", async () => {
      const seed = manager()
      await seed.createAllocation({ expectedOutsideBytes: 10 })
      const required = hard + reserve + 7 + 10
      for (const available of [
        0,
        required - 1,
        required,
        required + 1,
        required * 10,
      ]) {
        const disks = manager(available)
        expect(await disks.readAdmissionHeadroom(7)).toBe(
          await disks.hasAdmissionHeadroom(7),
        )
      }
      expect(await manager(required).readAdmissionHeadroom(7)).toBe(true)
      expect(await manager(required - 1).readAdmissionHeadroom(7)).toBe(false)
    })

    it("a failure to read is an error, where hasAdmissionHeadroom would say false", async () => {
      const unreadable = manager(0, {
        statFilesystem: async () => {
          throw new Error("statfs failed")
        },
      })
      expect(await unreadable.hasAdmissionHeadroom(0)).toBe(false)
      await expect(unreadable.readAdmissionHeadroom(0)).rejects.toThrow(
        "statfs failed",
      )
      await rm(bundlesRootDir, { recursive: true, force: true })
      await expect(manager().readAdmissionHeadroom(0)).rejects.toThrow()
      await expect(manager().readAdmissionHeadroom(-1)).rejects.toThrow()
    })

    it("a corrupt marker is an error too, not a refusal", async () => {
      const disks = manager()
      const allocation = await disks.createAllocation({
        expectedOutsideBytes: 10,
      })
      await writeFile(
        path.join(allocation.bundleDir, ".peephole-sandbox.json"),
        "{",
      )
      await expect(manager().readAdmissionHeadroom(0)).rejects.toThrow()
      expect(await manager().hasAdmissionHeadroom(0)).toBe(false)
    })

    it("retries once for a read that raced a create or destroy", async () => {
      let calls = 0
      const flaky = manager(0, {
        statFilesystem: async () => {
          calls += 1
          if (calls === 1) throw new Error("raced")
          return { bavail: Number.MAX_SAFE_INTEGER, bsize: 1, ffree: 1 }
        },
      })
      expect(await flaky.readAdmissionHeadroom(0)).toBe(true)
      expect(calls).toBe(2)
    })
  })
})

async function readdirNames(candidate: string): Promise<string[]> {
  return readdir(candidate)
}
