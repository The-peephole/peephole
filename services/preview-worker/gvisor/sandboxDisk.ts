import { randomBytes } from "node:crypto"
import {
  chmod,
  chown,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  statfs,
  writeFile,
} from "node:fs/promises"
import path from "node:path"

import type { ProcessRunner, ProcessRunResult } from "./processRunner"
import { NodeProcessRunner } from "./nodeProcessRunner"
import { SANDBOX_GID, SANDBOX_UID } from "./sandboxIdentity"

const MIB = 1024 * 1024
const GIB = 1024 * MIB
const COMMAND_TIMEOUT_MS = 30_000
const ALLOCATION_LOCK_TIMEOUT_MS = 10_000
const MAX_RETIRED_PER_SWEEP = 20
const UNKNOWN_LOCK_STALE_MS = 5 * 60_000
const BUNDLE_NAME_PATTERN = /^peephole-([a-f\d]{32})$/
const TEMPORARY_ALLOCATION_NAME_PATTERN =
  /^\.peephole-allocating-([a-f\d]{32})-([a-f\d]{32})$/
const RETIRED_ALLOCATION_NAME_PATTERN = /^\.peephole-destroying-([a-f\d]{32})$/
const LOOP_DEVICE_PATTERN = /^\/dev\/loop\d+$/
const MARKER_NAME = ".peephole-sandbox.json"
const IMAGE_NAME = "workspace.img"
const MOUNTPOINT_NAME = "workspace"
const ALLOCATION_LOCK_NAME = ".peephole-disk-allocation.lock"
const LOCK_OWNER_NAME = "owner.json"

export const DEFAULT_SANDBOX_DISK_LIMIT_BYTES = GIB
export const DEFAULT_HOST_DISK_RESERVE_BYTES = 2 * GIB
export const MIN_SANDBOX_DISK_LIMIT_BYTES = 32 * MIB
export const MAX_SANDBOX_DISK_LIMIT_BYTES = 16 * GIB

interface SandboxAllocationMarker {
  version: 1
  allocationId: string
  bundlePath: string
  imagePath: string
  mountpoint: string
  reservedOutsideBytes: number
}

interface AllocationLockOwner {
  version: 1
  pid: number
  bootId: string | null
  createdAt: string
}

export interface SandboxDiskAllocation {
  readonly allocationId: string
  readonly bundleDir: string
  readonly imagePath: string
  readonly mountpoint: string
}

export interface SandboxDiskHandle {
  readonly rootDir: string
  readonly hardLimitBytes: number
}

export interface CreateSandboxDiskAllocationOptions {
  /** Predictable bytes outside workspace.img that must fit before the base
   * rootfs copy begins (base rootfs + archive staging + artifact copy). */
  expectedOutsideBytes: number
}

export interface MountSandboxDiskOptions {
  /** Predictable future bytes outside workspace.img after the base rootfs
   * has already been copied (archive staging + artifact copy). */
  remainingOutsideBytes: number
}

export interface SandboxDiskManager {
  getBundlesRootDir(): Promise<string>
  createAllocation(
    options: CreateSandboxDiskAllocationOptions,
  ): Promise<SandboxDiskAllocation>
  mountWorkspace(
    allocation: SandboxDiskAllocation,
    options: MountSandboxDiskOptions,
  ): Promise<SandboxDiskHandle>
  updateReservedOutsideBytes(
    allocation: SandboxDiskAllocation,
    remainingOutsideBytes: number,
  ): Promise<void>
  readOwnedAllocation(bundleDir: string): Promise<SandboxDiskAllocation | null>
  listOwnedAllocations(): Promise<SandboxDiskAllocation[]>
  destroyAllocation(allocation: SandboxDiskAllocation): Promise<void>
  recoverAllocationLock(): Promise<void>
  /**
   * Finishes the removal of bundles that destroyAllocation() retired but could
   * not delete. Safe to run periodically in a live process (it only touches
   * `.peephole-destroying-*` directories and takes the allocation lock).
   * Optional so that test doubles need not implement it.
   */
  reapRetiredAllocations?(): Promise<number>
  /**
   * Read-only readiness probe: would the next allocation not be refused for
   * lack of space right now (the same hard limit + host reserve + bytes already
   * reserved by live bundles that createAllocation() requires)? Any error
   * answers false. Optional so that test doubles need not implement it.
   */
  hasAdmissionHeadroom?(expectedOutsideBytes?: number): Promise<boolean>
  /**
   * Read-only reading of the numbers the admission rule is built from, for
   * metrics: how many owned allocations exist, the bytes their markers reserve
   * outside their images, and the bytes available on the bundles filesystem.
   * Rejects (never answers 0) when any part cannot be read. Optional so that
   * test doubles need not implement it.
   */
  readAllocationReservation?(): Promise<AllocationReservation>
  /**
   * The same decision as hasAdmissionHeadroom, but a failure to read is an
   * error, not "no headroom": it answers false only when the admission rule
   * itself refuses (InsufficientHostDiskSpaceError), true when it admits, and
   * rejects when it could not decide. For metrics, where unknown must not be 0.
   */
  readAdmissionHeadroom?(expectedOutsideBytes?: number): Promise<boolean>
}

export interface AllocationReservation {
  /** Owned, marker-bearing allocations (not retired or in-construction directories). */
  readonly allocations: number
  /** The sum of their markers' `reservedOutsideBytes`: the value createAllocation() adds to its requirement. */
  readonly reservedOutsideBytes: number
  /** `bavail * bsize` of the bundles filesystem, as the admission rule reads it. */
  readonly freeBytes: number
}

export interface LoopbackSandboxDiskManagerOptions {
  bundlesRootDir?: string
  hardLimitBytes?: number
  minimumHostReserveBytes?: number
  processRunner?: ProcessRunner
  fallocateBinaryPath?: string
  mkfsExt4BinaryPath?: string
  mountBinaryPath?: string
  umountBinaryPath?: string
  losetupBinaryPath?: string
  findmntBinaryPath?: string
  now?: () => Date
  bootId?: () => Promise<string | null>
  processExists?: (pid: number) => boolean
  statFilesystem?: (candidate: string) => Promise<FilesystemCapacity>
  /** Unit-test seam for the privileged ownership boundary. Production uses
   * node:fs/promises chown so the mounted workspace remains owned by the
   * sandbox UID/GID. */
  chownPath?: (candidate: string, uid: number, gid: number) => Promise<void>
  /** Test seam for Windows, where opening a directory for fsync is not
   * supported. Production uses a real directory fsync on Linux. */
  syncDirectory?: (candidate: string) => Promise<void>
  /** Test seam for the final recursive removal of a destroyed bundle, so tests
   * can pause or fail it deterministically. Production removes recursively. */
  removeDirectory?: (candidate: string) => Promise<void>
}

/**
 * The admission rule refused a sandbox because the host filesystem does not
 * have the space it requires (hard limit + host reserve + outside bytes +
 * bytes already reserved). A typed error so that callers and metrics tell this
 * refusal from any other allocation failure without reading message text.
 * The message is the one it always had, and `name` stays "Error" so logs and
 * `String(error)` are unchanged.
 */
export class InsufficientHostDiskSpaceError extends Error {
  constructor(
    readonly availableBytes: number,
    readonly requiredBytes: number,
  ) {
    super(
      `Insufficient host disk space for a sandbox: ${String(availableBytes)} bytes available, ${String(requiredBytes)} required.`,
    )
  }
}

/**
 * True when `error` is, or was aggregated together with, an
 * InsufficientHostDiskSpaceError (createAllocation wraps the original error in
 * an AggregateError when removing the half-made bundle also fails). A plain
 * Error that merely says "no space" (a tool's ENOSPC, say) is not one: that is
 * a failed allocation, not an admission refusal.
 */
export function isInsufficientHostDiskSpace(
  error: unknown,
  depth = 0,
): boolean {
  if (error instanceof InsufficientHostDiskSpaceError) return true
  if (depth >= 3) return false
  if (error instanceof AggregateError)
    return error.errors.some((inner) =>
      isInsufficientHostDiskSpace(inner, depth + 1),
    )
  return false
}

/** What createAllocation's locked section hands back: the allocation, or the failure and what is left to remove. */
interface AllocationOutcome {
  readonly allocation: SandboxDiskAllocation | undefined
  readonly error: unknown
  /** The bundle was retired under the lock and still has to be removed (outside it). */
  readonly retired: string | undefined
  readonly cleanupError: unknown
}

export interface FilesystemCapacity {
  bavail: number
  bsize: number
  ffree: number
}

/**
 * Owns the complete lifecycle of a per-job, preallocated loop-backed ext4
 * filesystem. Only this class may unmount, detach, or recursively remove a
 * production bundle. Cleanup first proves marker ownership, exact canonical
 * paths, mount source/target/fstype, and loop backing-file identity.
 */
export class LoopbackSandboxDiskManager implements SandboxDiskManager {
  readonly hardLimitBytes: number
  readonly minimumHostReserveBytes: number
  private readonly bundlesRootDir: string
  private readonly processRunner: ProcessRunner
  private readonly fallocate: string
  private readonly mkfsExt4: string
  private readonly mount: string
  private readonly umount: string
  private readonly losetup: string
  private readonly findmnt: string
  private readonly now: () => Date
  private readonly readBootId: () => Promise<string | null>
  private readonly processExists: (pid: number) => boolean
  private readonly statFilesystem: (
    candidate: string,
  ) => Promise<FilesystemCapacity>
  private readonly chownPath: (
    candidate: string,
    uid: number,
    gid: number,
  ) => Promise<void>
  private readonly syncDirectory: (candidate: string) => Promise<void>
  private readonly removeDirectory: (candidate: string) => Promise<void>
  /** Retired bundles that destroyAllocation() in this process is removing now. */
  private readonly retiredInFlight = new Set<string>()

  constructor(options: LoopbackSandboxDiskManagerOptions = {}) {
    this.bundlesRootDir = options.bundlesRootDir ?? "/var/lib/peephole/jobs"
    this.hardLimitBytes =
      options.hardLimitBytes ?? DEFAULT_SANDBOX_DISK_LIMIT_BYTES
    this.minimumHostReserveBytes =
      options.minimumHostReserveBytes ?? DEFAULT_HOST_DISK_RESERVE_BYTES
    assertByteLimit(
      "sandbox hard disk limit",
      this.hardLimitBytes,
      MIN_SANDBOX_DISK_LIMIT_BYTES,
      MAX_SANDBOX_DISK_LIMIT_BYTES,
    )
    assertByteLimit(
      "minimum host disk reserve",
      this.minimumHostReserveBytes,
      0,
      Number.MAX_SAFE_INTEGER,
    )
    this.processRunner = options.processRunner ?? new NodeProcessRunner()
    this.fallocate = options.fallocateBinaryPath ?? "fallocate"
    this.mkfsExt4 = options.mkfsExt4BinaryPath ?? "mkfs.ext4"
    this.mount = options.mountBinaryPath ?? "mount"
    this.umount = options.umountBinaryPath ?? "umount"
    this.losetup = options.losetupBinaryPath ?? "losetup"
    this.findmnt = options.findmntBinaryPath ?? "findmnt"
    this.now = options.now ?? (() => new Date())
    this.readBootId = options.bootId ?? defaultBootId
    this.processExists = options.processExists ?? defaultProcessExists
    this.statFilesystem = options.statFilesystem ?? statfs
    this.chownPath = options.chownPath ?? chown
    this.syncDirectory = options.syncDirectory ?? fsyncDirectory
    this.removeDirectory = options.removeDirectory ?? removeDirectoryRecursively
  }

  async hasAdmissionHeadroom(expectedOutsideBytes = 0): Promise<boolean> {
    // Same requirement as createAllocation() for a job that will keep
    // `expectedOutsideBytes` outside its image. A read racing a concurrent
    // create/destroy of a bundle can fail once without the disk being short, so
    // one retry decides; a persistent error still answers false.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await this.checkAdmissionHeadroom(expectedOutsideBytes)
        return true
      } catch {
        // retry once, then fail closed
      }
    }
    return false
  }

  /** See SandboxDiskManager.readAdmissionHeadroom: same check, unknown stays unknown. */
  async readAdmissionHeadroom(expectedOutsideBytes = 0): Promise<boolean> {
    let lastError: unknown
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await this.checkAdmissionHeadroom(expectedOutsideBytes)
        return true
      } catch (error) {
        if (isInsufficientHostDiskSpace(error)) return false
        lastError = error
      }
    }
    throw lastError
  }

  /** The admission requirement itself; throws when it is not met or cannot be read. */
  private async checkAdmissionHeadroom(
    expectedOutsideBytes: number,
  ): Promise<void> {
    assertNonNegativeBytes("expected outside allocation", expectedOutsideBytes)
    const bundlesRoot = await realpath(this.bundlesRootDir)
    const reserved = await this.sumReservedOutsideBytes()
    await assertFreeSpace(
      bundlesRoot,
      this.hardLimitBytes +
        this.minimumHostReserveBytes +
        expectedOutsideBytes +
        reserved,
      this.statFilesystem,
    )
  }

  /**
   * Read-only: no directory is created (a missing bundles root rejects instead
   * of being made), no lock is taken (so it never waits for or delays an
   * allocation) and no state changes. The marker sum is the same
   * `sumMarkers` that admission uses. Like `hasAdmissionHeadroom`, a read that
   * races a concurrent create or destroy can fail once without anything being
   * wrong, so one retry decides; a persistent error rejects and the caller
   * treats the value as unknown.
   */
  async readAllocationReservation(): Promise<AllocationReservation> {
    let lastError: unknown
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const root = await realpath(this.bundlesRootDir)
        const allocations = await this.listAllocationsIn(root)
        const reservedOutsideBytes = await this.sumMarkers(allocations)
        const filesystem = await this.statFilesystem(root)
        const freeBytes = filesystem.bavail * filesystem.bsize
        if (!Number.isSafeInteger(freeBytes) || freeBytes < 0)
          throw new Error("Bundles filesystem capacity is not a valid number.")
        return {
          allocations: allocations.length,
          reservedOutsideBytes,
          freeBytes,
        }
      } catch (error) {
        lastError = error
      }
    }
    throw lastError
  }

  async createAllocation(
    options: CreateSandboxDiskAllocationOptions,
  ): Promise<SandboxDiskAllocation> {
    assertNonNegativeBytes(
      "expected outside allocation",
      options.expectedOutsideBytes,
    )
    await mkdir(this.bundlesRootDir, { recursive: true, mode: 0o700 })
    const bundlesRoot = await realpath(this.bundlesRootDir)

    const outcome = await this.withAllocationLock(
      async (): Promise<AllocationOutcome> => {
        const existingReservations = await this.sumReservedOutsideBytes()
        await assertFreeSpace(
          bundlesRoot,
          this.hardLimitBytes +
            this.minimumHostReserveBytes +
            options.expectedOutsideBytes +
            existingReservations,
          this.statFilesystem,
        )

        const allocationId = randomBytes(16).toString("hex")
        const bundleDir = path.join(bundlesRoot, `peephole-${allocationId}`)
        const allocation = allocationFor(bundleDir, allocationId)
        const temporaryDir = path.join(
          bundlesRoot,
          `.peephole-allocating-${allocationId}-${randomBytes(16).toString("hex")}`,
        )
        let temporaryCreated = false
        let published = false

        try {
          await mkdir(temporaryDir, { mode: 0o700 })
          temporaryCreated = true
          await writeDurableFile(
            path.join(temporaryDir, MARKER_NAME),
            `${JSON.stringify(toMarker(allocation, options.expectedOutsideBytes), null, 2)}\n`,
          )
          await this.syncDirectory(temporaryDir)
          if (await pathExists(bundleDir)) {
            throw new Error(
              "Final sandbox allocation path already exists; refusing to replace it.",
            )
          }
          await rename(temporaryDir, bundleDir)
          published = true
          await this.syncDirectory(bundlesRoot)

          // No loop, mount, image, or other host resource may be created before
          // the valid marker-bearing directory is atomically published.
          const image = await open(allocation.imagePath, "wx", 0o600)
          await image.close()
          await this.run(this.fallocate, [
            "--length",
            String(this.hardLimitBytes),
            allocation.imagePath,
          ])
          await assertFreeSpace(
            bundlesRoot,
            this.minimumHostReserveBytes +
              options.expectedOutsideBytes +
              existingReservations,
            this.statFilesystem,
          )
        } catch (error) {
          // This action holds the allocation lock, which is not re-entrant:
          // destroyAllocation() would wait for it for ALLOCATION_LOCK_TIMEOUT_MS
          // and then fail. The part of the removal that needs the lock (proving
          // ownership and unmounting nothing, then retiring the bundle by rename,
          // which is also what releases its reservation) therefore runs here with
          // the lock already held; the slow recursive removal runs after the
          // lock is released, exactly as in destroyAllocation().
          let retired: string | undefined
          let cleanupError: unknown
          try {
            if (published) {
              const owned = await this.requireOwnedAllocation(
                allocation.bundleDir,
              )
              assertSameAllocation(owned, allocation)
              await this.cleanupWorkspace(owned)
              retired = await this.retireUnderLock(owned)
            } else if (temporaryCreated) {
              await this.removeTransactionalTemporaryDirectory(
                bundlesRoot,
                temporaryDir,
              )
            }
          } catch (error) {
            cleanupError = error
          }
          return { allocation: undefined, error, retired, cleanupError }
        }

        return {
          allocation,
          error: undefined,
          retired: undefined,
          cleanupError: undefined,
        }
      },
    )
    if (outcome.allocation) return outcome.allocation

    // The lock is free again: remove the retired bundle (slow) outside it.
    let removalError: unknown
    if (outcome.retired !== undefined) {
      try {
        await this.removeRetiredBundle(outcome.retired, bundlesRoot)
      } catch (error) {
        removalError = error
      }
    }
    const cleanupFailure = outcome.cleanupError ?? removalError
    if (cleanupFailure !== undefined) {
      throw new AggregateError(
        [outcome.error, cleanupFailure],
        "Sandbox disk allocation failed and its new bundle could not be removed.",
        { cause: cleanupFailure },
      )
    }
    throw outcome.error
  }

  async getBundlesRootDir(): Promise<string> {
    await mkdir(this.bundlesRootDir, { recursive: true, mode: 0o700 })
    return realpath(this.bundlesRootDir)
  }

  async mountWorkspace(
    allocation: SandboxDiskAllocation,
    options: MountSandboxDiskOptions,
  ): Promise<SandboxDiskHandle> {
    assertNonNegativeBytes(
      "remaining outside allocation",
      options.remainingOutsideBytes,
    )
    const owned = await this.requireOwnedAllocation(allocation.bundleDir)
    assertSameAllocation(owned, allocation)

    let loopDevice: string | undefined

    try {
      await mkdir(owned.mountpoint, { mode: 0o700 })
      await assertOrdinaryPath(owned.imagePath, "file")
      await assertOrdinaryPath(owned.mountpoint, "directory")

      loopDevice = await this.withAllocationLock(async () => {
        const marker = await this.readMarker(owned)
        if (marker.reservedOutsideBytes !== options.remainingOutsideBytes) {
          throw new Error(
            "Sandbox outside-byte reservation was not updated before mounting.",
          )
        }
        await assertFreeSpace(
          owned.bundleDir,
          this.minimumHostReserveBytes + (await this.sumReservedOutsideBytes()),
          this.statFilesystem,
        )

        const result = await this.run(this.losetup, [
          "--find",
          "--show",
          "--nooverlap",
          owned.imagePath,
        ])
        const selected = result.stdout.trim()
        if (!LOOP_DEVICE_PATTERN.test(selected)) {
          throw new Error(`losetup returned an unsafe loop device: ${selected}`)
        }
        return selected
      })

      await this.run(this.mkfsExt4, [
        "-F",
        "-m",
        "0",
        "-E",
        "nodiscard",
        "-L",
        `peephole-${owned.allocationId.slice(0, 8)}`,
        loopDevice,
      ])
      await this.run(this.mount, [
        "-t",
        "ext4",
        "-o",
        "rw,nodev,nosuid,noatime,nodiscard",
        loopDevice,
        owned.mountpoint,
      ])

      const mounted = await this.readExactMount(owned.mountpoint)
      if (
        !mounted ||
        mounted.source !== loopDevice ||
        mounted.fstype !== "ext4"
      ) {
        throw new Error(
          "The sandbox workspace ext4 mount could not be verified.",
        )
      }

      await this.chownPath(owned.mountpoint, SANDBOX_UID, SANDBOX_GID)
      await chmod(owned.mountpoint, 0o700)
      const home = path.join(owned.mountpoint, ".home")
      const npmCache = path.join(home, ".npm")
      await mkdir(npmCache, { recursive: true, mode: 0o700 })
      await this.chownPath(home, SANDBOX_UID, SANDBOX_GID)
      await this.chownPath(npmCache, SANDBOX_UID, SANDBOX_GID)
      await chmod(home, 0o700)
      await chmod(npmCache, 0o700)

      return {
        rootDir: owned.mountpoint,
        hardLimitBytes: this.hardLimitBytes,
      }
    } catch (error) {
      try {
        await this.cleanupWorkspace(owned)
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          "Sandbox disk setup failed and its partial resources could not be cleaned safely.",
          { cause: cleanupError },
        )
      }
      throw error
    }
  }

  async updateReservedOutsideBytes(
    allocation: SandboxDiskAllocation,
    remainingOutsideBytes: number,
  ): Promise<void> {
    assertNonNegativeBytes(
      "remaining outside allocation",
      remainingOutsideBytes,
    )
    const owned = await this.requireOwnedAllocation(allocation.bundleDir)
    assertSameAllocation(owned, allocation)
    await this.withAllocationLock(async () => {
      const current = await this.readMarker(owned)
      const allReservations = await this.sumReservedOutsideBytes()
      await assertFreeSpace(
        owned.bundleDir,
        this.minimumHostReserveBytes +
          allReservations -
          current.reservedOutsideBytes +
          remainingOutsideBytes,
        this.statFilesystem,
      )
      const temporary = path.join(
        owned.bundleDir,
        `.peephole-marker-${randomBytes(8).toString("hex")}`,
      )
      await writeFile(
        temporary,
        `${JSON.stringify(toMarker(owned, remainingOutsideBytes), null, 2)}\n`,
        { encoding: "utf8", flag: "wx", mode: 0o600 },
      )
      await rename(temporary, path.join(owned.bundleDir, MARKER_NAME))
    })
  }

  async readOwnedAllocation(
    bundleDir: string,
  ): Promise<SandboxDiskAllocation | null> {
    try {
      return await this.requireOwnedAllocation(bundleDir)
    } catch {
      return null
    }
  }

  async listOwnedAllocations(): Promise<SandboxDiskAllocation[]> {
    await mkdir(this.bundlesRootDir, { recursive: true, mode: 0o700 })
    const root = await realpath(this.bundlesRootDir)
    return this.listAllocationsIn(root)
  }

  private async listAllocationsIn(
    root: string,
  ): Promise<SandboxDiskAllocation[]> {
    const entries = await readdir(root, { withFileTypes: true })
    const allocations: SandboxDiskAllocation[] = []

    for (const entry of entries) {
      if (!BUNDLE_NAME_PATTERN.test(entry.name)) continue
      if (!entry.isDirectory()) {
        throw new Error(
          `Peephole-shaped allocation path is not an ordinary directory: ${entry.name}`,
        )
      }
      // A directory with Peephole's unguessable allocation shape but a
      // missing/corrupt marker may be a partially mounted crash remnant. Do
      // not silently skip it and start new work; preserve it and fail closed.
      allocations.push(
        await this.requireOwnedAllocation(path.join(root, entry.name)),
      )
    }

    return allocations
  }

  async destroyAllocation(allocation: SandboxDiskAllocation): Promise<void> {
    const owned = await this.requireOwnedAllocation(allocation.bundleDir)
    assertSameAllocation(owned, allocation)
    await this.cleanupWorkspace(owned)

    // Retire the bundle atomically under the allocation lock before the slow
    // recursive removal. Admission and the reaper read every bundle's marker; a
    // recursive rm deletes the marker while the directory is still listed, which
    // those readers must treat as a corrupt remnant and fail closed on. Renaming
    // takes the bundle out of the owned set in one step (its reservation is
    // released only now, after the image, loop and mount are gone, and its bytes
    // stay visible to statfs until removed), so no reader can observe a
    // half-deleted bundle, and a second destroyer of the same bundle fails here
    // instead of releasing it twice. A real I/O error is still an error.
    const root = path.dirname(owned.bundleDir)
    const retired = await this.withAllocationLock(() =>
      this.retireUnderLock(owned),
    )
    await this.removeRetiredBundle(retired, root)
  }

  /**
   * Takes a bundle out of the owned set by one rename. The caller MUST hold the
   * allocation lock (which is not re-entrant): destroyAllocation() takes it
   * around this call, createAllocation()'s failure path already holds it. Every
   * ownership proof, the retired-name collision check and the in-flight
   * registration are here, so both callers have exactly the same guarantees.
   * Returns the retired path; removing it is removeRetiredBundle()'s job, done
   * after the lock is released.
   */
  private async retireUnderLock(owned: SandboxDiskAllocation): Promise<string> {
    const root = path.dirname(owned.bundleDir)
    const retired = path.join(
      root,
      `.peephole-destroying-${owned.allocationId}`,
    )
    const current = await this.requireOwnedAllocation(owned.bundleDir)
    assertSameAllocation(current, owned)
    if (await pathExists(retired)) {
      throw new Error(
        "Retired allocation path already exists; refusing to replace it.",
      )
    }
    // Registered before the lock is released, so the periodic sweep never
    // races this destroyer's own removal of the same directory.
    this.retiredInFlight.add(retired)
    try {
      await rename(owned.bundleDir, retired)
      await this.syncDirectory(root)
    } catch (error) {
      this.retiredInFlight.delete(retired)
      throw error
    }
    return retired
  }

  /** The slow recursive removal of a retired bundle; never called with the lock held. */
  private async removeRetiredBundle(
    retired: string,
    root: string,
  ): Promise<void> {
    try {
      await this.removeDirectory(retired)
      await this.syncDirectory(root)
    } finally {
      this.retiredInFlight.delete(retired)
    }
  }

  /**
   * Periodic counterpart of the retired-bundle part of recoverAllocationLock():
   * a removal that failed in destroyAllocation() otherwise keeps the bundle's
   * bytes until the next process start.
   *
   * The allocation lock is held only while the ownership, path, mount and
   * loop-device proofs run (the same checks as startup recovery); the slow
   * recursive removal happens after it is released, exactly like the removal
   * in destroyAllocation(), because other callers give up after
   * ALLOCATION_LOCK_TIMEOUT_MS and a multi-gigabyte removal must not make new
   * jobs fail. Bundles that destroyAllocation() in this process is removing are
   * skipped. At most MAX_RETIRED_PER_SWEEP are handled per call, every one is
   * attempted even if another is unsafe (left in place, fail closed), and the
   * first failure is rethrown afterwards so it stays visible. Temporary
   * transaction directories are not touched. Returns the number removed.
   */
  async reapRetiredAllocations(): Promise<number> {
    const root = await realpath(this.bundlesRootDir).catch(() => null)
    if (!root) return 0
    let firstFailure: unknown
    const verified: string[] = []
    await this.withAllocationLock(async () => {
      const entries = await readdir(root, { withFileTypes: true })
      for (const entry of entries) {
        if (verified.length >= MAX_RETIRED_PER_SWEEP) break
        if (!RETIRED_ALLOCATION_NAME_PATTERN.test(entry.name)) continue
        const candidate = path.join(root, entry.name)
        if (this.retiredInFlight.has(candidate)) continue
        try {
          if (await this.verifyRetiredAllocation(root, candidate)) {
            verified.push(candidate)
            this.retiredInFlight.add(candidate)
          }
        } catch (error) {
          firstFailure ??= error
        }
      }
    })
    let removed = 0
    for (const candidate of verified) {
      try {
        await this.removeDirectory(candidate)
        await this.syncDirectory(root)
        removed += 1
      } catch (error) {
        firstFailure ??= error
      } finally {
        this.retiredInFlight.delete(candidate)
      }
    }
    if (firstFailure !== undefined) throw firstFailure
    return removed
  }

  async recoverAllocationLock(): Promise<void> {
    const root = await realpath(this.bundlesRootDir).catch(() => null)
    if (!root) return
    // withAllocationLock first proves any previous owner stale (boot-id/pid),
    // then serializes the scan. Consequently a live allocator can never have
    // its in-progress temporary directory removed by startup recovery.
    await this.withAllocationLock(async () => {
      const entries = await readdir(root, { withFileTypes: true })
      for (const entry of entries) {
        if (RETIRED_ALLOCATION_NAME_PATTERN.test(entry.name)) {
          await this.removeRetiredAllocation(root, path.join(root, entry.name))
          continue
        }
        if (!TEMPORARY_ALLOCATION_NAME_PATTERN.test(entry.name)) continue
        await this.removeTransactionalTemporaryDirectory(
          root,
          path.join(root, entry.name),
        )
      }
    })
  }

  /** Finishes the removal of a bundle retired by destroyAllocation() whose
   * recursive removal was interrupted or failed. Runs under the allocation lock. */
  private async removeRetiredAllocation(
    root: string,
    candidate: string,
  ): Promise<void> {
    if (await this.verifyRetiredAllocation(root, candidate)) {
      await this.removeDirectory(candidate)
      await this.syncDirectory(root)
    }
  }

  /**
   * Every ownership, path, mount and loop-device proof that must hold before a
   * retired bundle may be deleted. Returns false when it has already vanished.
   * Runs under the allocation lock; the removal itself does not need it.
   */
  private async verifyRetiredAllocation(
    root: string,
    candidate: string,
  ): Promise<boolean> {
    const expectedRoot = await realpath(this.bundlesRootDir)
    if (
      root !== expectedRoot ||
      path.dirname(path.resolve(candidate)) !== root
    ) {
      throw new Error(
        "Refusing to remove a retired allocation outside its owned root.",
      )
    }
    const match = RETIRED_ALLOCATION_NAME_PATTERN.exec(path.basename(candidate))
    if (!match?.[1]) {
      throw new Error("Retired allocation name is not owned by Peephole.")
    }
    // A destroyer (or another recovery) may finish between readdir and here.
    const stats = await lstat(candidate).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null
        throw error
      },
    )
    if (!stats) return false
    if (!stats.isDirectory() || stats.isSymbolicLink()) {
      throw new Error(
        "Peephole-shaped retired allocation is not an ordinary directory.",
      )
    }
    if ((await realpath(candidate)) !== path.resolve(candidate)) {
      throw new Error("Retired allocation canonical path is unsafe.")
    }
    if (await pathExists(path.join(root, `peephole-${match[1]}`))) {
      throw new Error(
        "Retired and final allocation paths both exist; refusing guessed cleanup.",
      )
    }
    // destroyAllocation() retires a bundle only after the workspace was
    // unmounted and its loop detached; prove it again before deleting anything.
    const mountpoint = path.join(candidate, MOUNTPOINT_NAME)
    const imagePath = path.join(candidate, IMAGE_NAME)
    if (await this.readExactMount(mountpoint)) {
      throw new Error("Refusing to remove a still-mounted retired allocation.")
    }
    const mappings = await this.mappingsForImage(
      await this.listLoopMappings(),
      imagePath,
    )
    if (mappings.length > 0) {
      throw new Error(
        "Refusing to remove a retired allocation with an attached loop device.",
      )
    }
    return true
  }

  private async removeTransactionalTemporaryDirectory(
    root: string,
    candidate: string,
  ): Promise<void> {
    const expectedRoot = await realpath(this.bundlesRootDir)
    if (
      root !== expectedRoot ||
      path.dirname(path.resolve(candidate)) !== root
    ) {
      throw new Error(
        "Refusing to remove a temporary allocation outside its owned root.",
      )
    }

    const match = TEMPORARY_ALLOCATION_NAME_PATTERN.exec(
      path.basename(candidate),
    )
    if (!match?.[1]) {
      throw new Error("Temporary allocation name is not owned by Peephole.")
    }

    const stats = await lstat(candidate).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null
        throw error
      },
    )
    if (!stats) return
    if (!stats.isDirectory() || stats.isSymbolicLink()) {
      throw new Error(
        "Peephole-shaped temporary allocation is not an ordinary directory.",
      )
    }
    if ((await realpath(candidate)) !== path.resolve(candidate)) {
      throw new Error("Temporary allocation canonical path is unsafe.")
    }

    const finalBundle = path.join(root, `peephole-${match[1]}`)
    if (await pathExists(finalBundle)) {
      throw new Error(
        "Temporary and final allocation paths both exist; refusing guessed cleanup.",
      )
    }

    const contents = await readdir(candidate, { withFileTypes: true })
    if (
      contents.length > 1 ||
      (contents.length === 1 && contents[0]?.name !== MARKER_NAME)
    ) {
      throw new Error(
        "Temporary allocation contains an unexpected host resource.",
      )
    }
    const marker = contents[0]
    if (marker) {
      const markerPath = path.join(candidate, MARKER_NAME)
      const markerStats = await lstat(markerPath)
      if (
        !marker.isFile() ||
        marker.isSymbolicLink() ||
        !markerStats.isFile() ||
        markerStats.isSymbolicLink() ||
        markerStats.size > 16 * 1024
      ) {
        throw new Error(
          "Temporary allocation marker is not a bounded ordinary file.",
        )
      }
      // A crash may leave a partial marker write. Exact random naming, the
      // allocation lock, direct-child validation, and marker-only contents
      // prove this pre-publication directory has no host resources to detach.
      await rm(markerPath, { force: false })
    }
    await rmdir(candidate)
    await this.syncDirectory(root)
  }

  private async cleanupWorkspace(
    allocation: SandboxDiskAllocation,
  ): Promise<void> {
    const mount = await this.readExactMount(allocation.mountpoint)
    const loopMappings = await this.listLoopMappings()
    const backingMappings = await this.mappingsForImage(
      loopMappings,
      allocation.imagePath,
    )

    if (backingMappings.length > 1) {
      throw new Error("Multiple loop devices reference one Peephole image.")
    }

    if (mount) {
      if (
        mount.fstype !== "ext4" ||
        !LOOP_DEVICE_PATTERN.test(mount.source) ||
        backingMappings.length !== 1 ||
        backingMappings[0]?.name !== mount.source
      ) {
        throw new Error(
          "Refusing to unmount a workspace whose source, target, fstype, and backing file do not all match.",
        )
      }
      await this.run(this.umount, ["--", allocation.mountpoint])
      if (await this.readExactMount(allocation.mountpoint)) {
        throw new Error("Sandbox workspace remained mounted after umount.")
      }
    }

    const afterUnmount = await this.mappingsForImage(
      await this.listLoopMappings(),
      allocation.imagePath,
    )
    if (afterUnmount.length > 1) {
      throw new Error("Multiple loop devices reference one Peephole image.")
    }
    const loop = afterUnmount[0]
    if (loop) {
      await this.run(this.losetup, ["--detach", loop.name])
    }

    const remaining = await this.mappingsForImage(
      await this.listLoopMappings(),
      allocation.imagePath,
    )
    if (remaining.length > 0) {
      throw new Error("Sandbox loop device remained attached after detach.")
    }
    if (await this.readExactMount(allocation.mountpoint)) {
      throw new Error("Refusing to remove a still-mounted sandbox bundle.")
    }

    await rm(allocation.imagePath, { force: true })
    await rmdir(allocation.mountpoint).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
    })
  }

  private async requireOwnedAllocation(
    candidateBundle: string,
  ): Promise<SandboxDiskAllocation> {
    const root = await realpath(this.bundlesRootDir)
    const bundle = await realpath(candidateBundle)
    if (path.dirname(bundle) !== root) {
      throw new Error("Sandbox bundle is not a direct child of its owned root.")
    }
    const match = BUNDLE_NAME_PATTERN.exec(path.basename(bundle))
    if (!match?.[1])
      throw new Error("Sandbox bundle name is not owned by Peephole.")
    await assertOrdinaryPath(bundle, "directory")

    const markerPath = path.join(bundle, MARKER_NAME)
    await assertOrdinaryPath(markerPath, "file")
    const parsed: unknown = JSON.parse(await readFile(markerPath, "utf8"))
    const allocation = allocationFor(bundle, match[1])
    if (!isExpectedMarker(parsed, allocation)) {
      throw new Error(
        "Sandbox ownership marker does not match canonical paths.",
      )
    }

    await assertOptionalOrdinaryPath(allocation.imagePath, "file")
    await assertOptionalOrdinaryPath(allocation.mountpoint, "directory")
    return allocation
  }

  private async readMarker(
    allocation: SandboxDiskAllocation,
  ): Promise<SandboxAllocationMarker> {
    const parsed: unknown = JSON.parse(
      await readFile(path.join(allocation.bundleDir, MARKER_NAME), "utf8"),
    )
    if (!isExpectedMarker(parsed, allocation)) {
      throw new Error(
        "Sandbox ownership marker does not match canonical paths.",
      )
    }
    return parsed
  }

  private async sumReservedOutsideBytes(): Promise<number> {
    return this.sumMarkers(await this.listOwnedAllocations())
  }

  /** The one place the reservations are added up (admission and the metrics reading share it). */
  private async sumMarkers(
    allocations: readonly SandboxDiskAllocation[],
  ): Promise<number> {
    let total = 0
    for (const allocation of allocations) {
      total += (await this.readMarker(allocation)).reservedOutsideBytes
      if (!Number.isSafeInteger(total)) {
        throw new Error("Sandbox outside-byte reservations overflowed.")
      }
    }
    return total
  }

  private async readExactMount(
    mountpoint: string,
  ): Promise<MountRecord | null> {
    const result = await this.processRunner.run(
      this.findmnt,
      [
        "--json",
        "--mountpoint",
        mountpoint,
        "--output",
        "SOURCE,TARGET,FSTYPE",
      ],
      { timeoutMs: COMMAND_TIMEOUT_MS },
    )
    if (
      result.exitCode === 1 &&
      !result.timedOut &&
      result.stdout.trim() === "" &&
      result.stderr.trim() === ""
    )
      return null
    if (result.exitCode !== 0 || result.timedOut) {
      throw commandError(this.findmnt, result)
    }

    const parsed: unknown = JSON.parse(result.stdout)
    const filesystems = isRecord(parsed) ? parsed.filesystems : undefined
    if (!Array.isArray(filesystems) || filesystems.length !== 1) {
      throw new Error("findmnt returned an ambiguous workspace mount result.")
    }
    const entry = filesystems[0]
    if (
      !isRecord(entry) ||
      typeof entry.source !== "string" ||
      typeof entry.target !== "string" ||
      typeof entry.fstype !== "string" ||
      path.resolve(entry.target) !== path.resolve(mountpoint)
    ) {
      throw new Error("findmnt returned an unsafe workspace mount result.")
    }
    return { source: entry.source, target: entry.target, fstype: entry.fstype }
  }

  private async listLoopMappings(): Promise<LoopMapping[]> {
    const result = await this.run(this.losetup, [
      "--json",
      "--list",
      "--output",
      "NAME,BACK-FILE",
    ])
    const parsed: unknown = JSON.parse(result.stdout)
    const devices = isRecord(parsed) ? parsed.loopdevices : undefined
    if (!Array.isArray(devices)) {
      throw new Error("losetup returned an invalid loop-device list.")
    }
    return devices.map((entry) => {
      if (
        !isRecord(entry) ||
        typeof entry.name !== "string" ||
        typeof entry["back-file"] !== "string" ||
        !LOOP_DEVICE_PATTERN.test(entry.name)
      ) {
        throw new Error("losetup returned an unsafe loop-device record.")
      }
      return { name: entry.name, backingFile: entry["back-file"] }
    })
  }

  private async mappingsForImage(
    mappings: readonly LoopMapping[],
    expectedImage: string,
  ): Promise<LoopMapping[]> {
    const expected = await realpath(expectedImage).catch(() =>
      path.resolve(expectedImage),
    )
    const matches: LoopMapping[] = []
    for (const mapping of mappings) {
      const backing = await realpath(mapping.backingFile).catch(() => null)
      if (backing === expected) matches.push(mapping)
    }
    return matches
  }

  private async withAllocationLock<T>(action: () => Promise<T>): Promise<T> {
    const root = await realpath(this.bundlesRootDir)
    const lockDir = path.join(root, ALLOCATION_LOCK_NAME)
    const deadline = this.now().getTime() + ALLOCATION_LOCK_TIMEOUT_MS

    for (;;) {
      try {
        await mkdir(lockDir, { mode: 0o700 })
        break
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
        const state = await this.lockState(lockDir)
        if (state === "stale") {
          await this.removeKnownLock(lockDir)
          continue
        }
        if (this.now().getTime() >= deadline) {
          throw new Error(
            "Timed out waiting for the sandbox disk allocation lock.",
            {
              cause: error,
            },
          )
        }
        await delay(50)
        continue
      }
    }

    let result!: T
    let actionError: unknown
    try {
      const owner: AllocationLockOwner = {
        version: 1,
        pid: process.pid,
        bootId: await this.readBootId(),
        createdAt: this.now().toISOString(),
      }
      await writeFile(
        path.join(lockDir, LOCK_OWNER_NAME),
        JSON.stringify(owner),
        { flag: "wx", mode: 0o600 },
      )
      result = await action()
    } catch (error) {
      actionError = error
    }
    let cleanupError: unknown
    try {
      await this.removeKnownLock(lockDir)
    } catch (error) {
      cleanupError = error
    }
    if (actionError !== undefined && cleanupError !== undefined) {
      throw new AggregateError(
        [actionError, cleanupError],
        "Sandbox allocation action failed and its lock could not be released.",
        { cause: actionError },
      )
    }
    if (cleanupError !== undefined) throw cleanupError
    if (actionError !== undefined) throw actionError
    return result
  }

  private async lockState(
    lockDir: string,
  ): Promise<"absent" | "live" | "stale"> {
    const stats = await lstat(lockDir).catch(() => null)
    if (!stats) return "absent"
    if (!stats.isDirectory() || stats.isSymbolicLink()) {
      throw new Error("Sandbox disk allocation lock path is not a directory.")
    }

    try {
      const owner: unknown = JSON.parse(
        await readFile(path.join(lockDir, LOCK_OWNER_NAME), "utf8"),
      )
      if (!isLockOwner(owner)) throw new Error("invalid owner")
      const currentBootId = await this.readBootId()
      if (
        owner.bootId !== null &&
        currentBootId !== null &&
        owner.bootId !== currentBootId
      ) {
        return "stale"
      }
      return this.processExists(owner.pid) ? "live" : "stale"
    } catch {
      return this.now().getTime() - stats.mtimeMs > UNKNOWN_LOCK_STALE_MS
        ? "stale"
        : "live"
    }
  }

  private async removeKnownLock(lockDir: string): Promise<void> {
    const root = await realpath(this.bundlesRootDir)
    if (
      path.dirname(lockDir) !== root ||
      path.basename(lockDir) !== ALLOCATION_LOCK_NAME
    ) {
      throw new Error("Refusing to remove an unexpected disk allocation lock.")
    }
    const quarantine = path.join(
      root,
      `.peephole-disk-lock-stale-${randomBytes(8).toString("hex")}`,
    )
    try {
      await rename(lockDir, quarantine)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return
      throw error
    }
    await rm(quarantine, { recursive: true, force: false })
  }

  private async run(
    command: string,
    args: string[],
  ): Promise<ProcessRunResult> {
    const result = await this.processRunner.run(command, args, {
      timeoutMs: COMMAND_TIMEOUT_MS,
    })
    if (result.exitCode !== 0 || result.timedOut) {
      throw commandError(command, result)
    }
    return result
  }
}

interface MountRecord {
  source: string
  target: string
  fstype: string
}

interface LoopMapping {
  name: string
  backingFile: string
}

function allocationFor(
  bundleDir: string,
  allocationId: string,
): SandboxDiskAllocation {
  return {
    allocationId,
    bundleDir,
    imagePath: path.join(bundleDir, IMAGE_NAME),
    mountpoint: path.join(bundleDir, MOUNTPOINT_NAME),
  }
}

function toMarker(
  allocation: SandboxDiskAllocation,
  reservedOutsideBytes: number,
): SandboxAllocationMarker {
  return {
    version: 1,
    allocationId: allocation.allocationId,
    bundlePath: allocation.bundleDir,
    imagePath: allocation.imagePath,
    mountpoint: allocation.mountpoint,
    reservedOutsideBytes,
  }
}

function isExpectedMarker(
  value: unknown,
  allocation: SandboxDiskAllocation,
): value is SandboxAllocationMarker {
  if (!isRecord(value)) return false
  return (
    value.version === 1 &&
    value.allocationId === allocation.allocationId &&
    value.bundlePath === allocation.bundleDir &&
    value.imagePath === allocation.imagePath &&
    value.mountpoint === allocation.mountpoint &&
    Number.isSafeInteger(value.reservedOutsideBytes) &&
    Number(value.reservedOutsideBytes) >= 0
  )
}

function isLockOwner(value: unknown): value is AllocationLockOwner {
  return (
    isRecord(value) &&
    value.version === 1 &&
    Number.isSafeInteger(value.pid) &&
    Number(value.pid) > 0 &&
    (value.bootId === null || typeof value.bootId === "string") &&
    typeof value.createdAt === "string"
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

/**
 * Production removal of a retired bundle (exported so tests can pause it half-way).
 * A retired directory has already been proven owned and unmounted, and may be removed
 * concurrently by startup recovery, so a path that vanishes underneath the removal is
 * the expected outcome (force). Any other error still propagates, and the directory
 * must really be gone afterwards.
 */
export async function removeDirectoryRecursively(
  candidate: string,
): Promise<void> {
  await rm(candidate, { recursive: true, force: true })
  if (await pathExists(candidate)) {
    throw new Error("Retired sandbox allocation still exists after removal.")
  }
}

async function assertOrdinaryPath(
  candidate: string,
  expected: "file" | "directory",
): Promise<void> {
  const stats = await lstat(candidate)
  const matches = expected === "file" ? stats.isFile() : stats.isDirectory()
  if (!matches || stats.isSymbolicLink()) {
    throw new Error(`Expected ordinary ${expected}: ${candidate}`)
  }
}

async function assertOptionalOrdinaryPath(
  candidate: string,
  expected: "file" | "directory",
): Promise<void> {
  try {
    await assertOrdinaryPath(candidate, expected)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
}

function assertSameAllocation(
  expected: SandboxDiskAllocation,
  actual: SandboxDiskAllocation,
): void {
  if (
    expected.allocationId !== actual.allocationId ||
    expected.bundleDir !== actual.bundleDir ||
    expected.imagePath !== actual.imagePath ||
    expected.mountpoint !== actual.mountpoint
  ) {
    throw new Error("Sandbox allocation does not match its ownership marker.")
  }
}

function assertByteLimit(
  name: string,
  value: number,
  minimum: number,
  maximum: number,
): void {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be between ${minimum} and ${maximum} bytes.`)
  }
}

function assertNonNegativeBytes(name: string, value: number): void {
  assertByteLimit(name, value, 0, Number.MAX_SAFE_INTEGER)
}

async function assertFreeSpace(
  candidate: string,
  requiredBytes: number,
  getFilesystem: (candidate: string) => Promise<FilesystemCapacity>,
) {
  const filesystem = await getFilesystem(candidate)
  const availableBytes = filesystem.bavail * filesystem.bsize
  if (availableBytes < requiredBytes) {
    throw new InsufficientHostDiskSpaceError(availableBytes, requiredBytes)
  }
}

async function writeDurableFile(candidate: string, contents: string) {
  const handle = await open(candidate, "wx", 0o600)
  try {
    await handle.writeFile(contents, "utf8")
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function fsyncDirectory(candidate: string): Promise<void> {
  const handle = await open(candidate, "r")
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function pathExists(candidate: string): Promise<boolean> {
  try {
    await lstat(candidate)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
    throw error
  }
}

function commandError(command: string, result: ProcessRunResult): Error {
  return new Error(
    `${command} failed (exit ${String(result.exitCode)}, timedOut=${String(result.timedOut)}): ${result.stderr || result.stdout}`,
  )
}

async function defaultBootId(): Promise<string | null> {
  try {
    return (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim()
  } catch {
    return null
  }
}

function defaultProcessExists(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

/** Conservative logical byte count used only for pre-copy admission. A second
 * free-space check after the real copy accounts for actual allocation. */
export async function directoryLogicalBytes(root: string): Promise<number> {
  const rootStats = await stat(root)
  if (!rootStats.isDirectory()) throw new Error(`Not a directory: ${root}`)
  let total = rootStats.size
  const entries = await readdir(root, { withFileTypes: true })
  for (const entry of entries) {
    const candidate = path.join(root, entry.name)
    if (entry.isDirectory()) {
      total += await directoryLogicalBytes(candidate)
    } else {
      total += (await lstat(candidate)).size
    }
  }
  return total
}
