import { performance } from "node:perf_hooks"
import type { ResourceAdmissionConfig } from "./config"
import { createLinuxMemoryReader } from "./linuxMemoryReader"
import { readMemoryHeadroom, type MemoryReadPort } from "./resourceMemoryProbe"
import {
  ResourceAdmissionGate,
  type AdmissionClock,
} from "../preview-worker/resourceAdmission"
import {
  createAdmissionDiskProbe,
  isCleanDiskShortage,
} from "../preview-worker/gvisor/resourceAdmissionDisk"
import type { SandboxDiskManager } from "../preview-worker/gvisor/sandboxDisk"
import type { PreviewJobWorkerOptions } from "../preview-worker/worker"

const clock: AdmissionClock = {
  now: () => performance.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
}

/** Test seam for read-only host observation. OFF never constructs or invokes it. */
export async function createProductionResourceAdmission(options: {
  config: ResourceAdmissionConfig
  disk: Pick<SandboxDiskManager, "readAdmissionHeadroom">
  expectedOutsideBytes: () => Promise<number>
  hardLimitBytes: number
  makeReader?: () => MemoryReadPort
}): Promise<PreviewJobWorkerOptions["admission"]> {
  if (!options.config.enabled) return undefined
  const config = options.config
  const reader = (options.makeReader ?? createLinuxMemoryReader)()
  await bounded(readMemoryHeadroom(reader)) // Unknown or unsupported is a startup failure, not permission to run.
  const outside = await bounded(options.expectedOutsideBytes())
  const diskBytes = outside + options.hardLimitBytes
  if (
    !Number.isSafeInteger(outside) ||
    outside < 0 ||
    !Number.isSafeInteger(options.hardLimitBytes) ||
    options.hardLimitBytes < 0 ||
    !Number.isSafeInteger(diskBytes)
  )
    throw new RangeError("Invalid admission disk budget")
  const disk = createAdmissionDiskProbe(
    options.disk,
    options.expectedOutsideBytes,
  )
  // A false answer means genuine pressure; an exception means startup cannot establish capability.
  await bounded(
    disk({
      pendingDiskBytes: 0,
      reservedMemoryBytes: 0,
      request: {
        diskBytes,
        memoryBytes: config.futureGrowthBytes,
        deadline: 0,
        minimumExecutionMs: 0,
        signal: new AbortController().signal,
      },
    }),
  )
  const gate = new ResourceAdmissionGate(
    {
      disk,
      memory: async (snapshot) => {
        const required =
          config.hostReserveBytes +
          snapshot.reservedMemoryBytes +
          snapshot.request.memoryBytes
        if (!Number.isSafeInteger(required))
          throw new RangeError("Invalid memory budget")
        const observed = await readMemoryHeadroom(reader)
        return observed.effectiveBytes >= required
      },
    },
    clock,
    { pollMs: 1000, probeTimeoutMs: 2000 },
  )
  return {
    gate,
    now: clock.now,
    waitBudgetMs: config.waitBudgetMs,
    minimumExecutionMs: config.minimumExecutionMs,
    retryDelayMs: 1000,
    diskBytes,
    memoryBytes: config.futureGrowthBytes,
    isCleanDiskShortage,
  }
}

async function bounded<T>(operation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("Resource admission probe timed out")),
          5000,
        )
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}
