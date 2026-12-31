import { mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import {
  GVisorSandboxProvisioner,
  type SandboxAdmissionObserver,
  type SandboxAdmissionResult,
} from "../services/preview-worker/gvisor/gvisorSandboxProvisioner"
import {
  InsufficientHostDiskSpaceError,
  type CreateSandboxDiskAllocationOptions,
  type SandboxDiskAllocation,
} from "../services/preview-worker/gvisor/sandboxDisk"
import type { ProcessRunner } from "../services/preview-worker/gvisor/processRunner"
import { FakeSandboxDiskManager } from "./fakeSandboxDiskManager"
import { portableRootfsCopier } from "./support/portableRootfsCopier"

const runner: ProcessRunner = {
  run: async () => ({ exitCode: 0, timedOut: false, stdout: "", stderr: "" }),
}

describe("sandbox admission outcomes, observed at GVisorSandboxProvisioner.allocate", () => {
  let baseRootfsImage: string
  let bundlesRootDir: string
  beforeEach(async () => {
    baseRootfsImage = await mkdtemp(path.join(os.tmpdir(), "peephole-base-"))
    await writeFile(path.join(baseRootfsImage, "base-file"), "trusted")
    bundlesRootDir = await mkdtemp(path.join(os.tmpdir(), "peephole-bundles-"))
  })
  afterEach(async () => {
    await rm(baseRootfsImage, { recursive: true, force: true })
    await rm(bundlesRootDir, { recursive: true, force: true })
  })

  class Disk extends FakeSandboxDiskManager {
    failWith: unknown
    override async createAllocation(
      options: CreateSandboxDiskAllocationOptions,
    ): Promise<SandboxDiskAllocation> {
      if (this.failWith !== undefined) throw this.failWith
      return super.createAllocation(options)
    }
  }
  function provisioner(
    disk: Disk,
    observer?: SandboxAdmissionObserver,
    rootfsCopier = portableRootfsCopier,
  ) {
    return new GVisorSandboxProvisioner({
      baseRootfsImage,
      rootfsCopier,
      bundlesRootDir,
      processRunner: runner,
      diskManager: disk,
      admissionObserver: observer,
    })
  }
  const seen = () => {
    const results: SandboxAdmissionResult[] = []
    return {
      results,
      observer: { record: (r: SandboxAdmissionResult) => void results.push(r) },
    }
  }

  it("a built sandbox is admitted, once", async () => {
    const { results, observer } = seen()
    const workspace = await provisioner(
      new Disk(bundlesRootDir),
      observer,
    ).allocate("job-1")
    expect(results).toEqual(["admitted"])
    await workspace.destroy()
  })

  it("the typed host-disk refusal is refused_disk, and the error that reaches the caller is the original", async () => {
    const { results, observer } = seen()
    const disk = new Disk(bundlesRootDir)
    disk.failWith = new InsufficientHostDiskSpaceError(1, 2)
    const failure = await provisioner(disk, observer)
      .allocate("job-2")
      .catch((e: unknown) => e)
    expect(failure).toBe(disk.failWith)
    expect(results).toEqual(["refused_disk"])
  })

  it("the typed refusal is recognised inside an AggregateError too", async () => {
    const { results, observer } = seen()
    const disk = new Disk(bundlesRootDir)
    disk.failWith = new AggregateError(
      [new InsufficientHostDiskSpaceError(1, 2), new Error("cleanup")],
      "x",
    )
    await provisioner(disk, observer)
      .allocate("job-3")
      .catch(() => undefined)
    expect(results).toEqual(["refused_disk"])
  })

  it.each([
    [
      "a plain error that repeats the refusal's words",
      new Error(
        "Insufficient host disk space for a sandbox: 1 bytes available, 2 required.",
      ),
    ],
    ["a tool's ENOSPC", new Error("fallocate: No space left on device")],
    ["a non-error value", "no space"],
    ["any other failure", new Error("loop device busy")],
  ])(
    "%s is failed, never refused_disk: the cause is not guessed from text",
    async (_label, failure) => {
      const { results, observer } = seen()
      const disk = new Disk(bundlesRootDir)
      disk.failWith = failure
      await provisioner(disk, observer)
        .allocate("job-4")
        .catch(() => undefined)
      expect(results).toEqual(["failed"])
    },
  )

  it("a failure after the disk was granted (the rootfs copy) is failed, and the original error is rethrown", async () => {
    const { results, observer } = seen()
    const copyFailure = new Error("copy broke")
    const failure = await provisioner(new Disk(bundlesRootDir), observer, {
      copy: async () => {
        throw copyFailure
      },
    })
      .allocate("job-5")
      .catch((e: unknown) => e)
    expect(failure).toBe(copyFailure)
    expect(results).toEqual(["failed"])
  })

  it("an observer that throws changes neither the workspace nor the error", async () => {
    const broken: SandboxAdmissionObserver = {
      record() {
        throw new Error("observer broke")
      },
    }
    const ok = await provisioner(new Disk(bundlesRootDir), broken).allocate(
      "job-6",
    )
    expect(ok.rootDir.endsWith("workspace")).toBe(true)
    await ok.destroy()
    const disk = new Disk(bundlesRootDir)
    disk.failWith = new InsufficientHostDiskSpaceError(1, 2)
    await expect(provisioner(disk, broken).allocate("job-7")).rejects.toBe(
      disk.failWith,
    )
  })

  it("without an observer allocate behaves exactly as before (same outcome, same error)", async () => {
    const plain = await provisioner(new Disk(bundlesRootDir)).allocate("job-8")
    expect(plain.rootDir.endsWith("workspace")).toBe(true)
    await plain.destroy()
    const disk = new Disk(bundlesRootDir)
    disk.failWith = new InsufficientHostDiskSpaceError(1, 2)
    await expect(provisioner(disk).allocate("job-9")).rejects.toBe(
      disk.failWith,
    )
  })

  it("counts one result per allocate call, so requests, grants and refusals are separate numbers", async () => {
    const { results, observer } = seen()
    const disk = new Disk(bundlesRootDir)
    const p = provisioner(disk, observer)
    const a = await p.allocate("a")
    disk.failWith = new InsufficientHostDiskSpaceError(1, 2)
    await p.allocate("b").catch(() => undefined)
    await p.allocate("c").catch(() => undefined)
    disk.failWith = undefined
    const d = await p.allocate("d")
    expect(results).toEqual([
      "admitted",
      "refused_disk",
      "refused_disk",
      "admitted",
    ])
    await a.destroy()
    await d.destroy()
  })
})
