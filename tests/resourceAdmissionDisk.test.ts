import { describe, expect, it, vi } from "vitest"
import {
  createAdmissionDiskProbe,
  isCleanDiskShortage,
} from "../services/preview-worker/gvisor/resourceAdmissionDisk"
import { InsufficientHostDiskSpaceError } from "../services/preview-worker/gvisor/sandboxDisk"
import type { AdmissionSnapshot } from "../services/preview-worker/resourceAdmission"

const snapshot: AdmissionSnapshot = {
  pendingDiskBytes: 25,
  reservedMemoryBytes: 0,
  request: {
    diskBytes: 30,
    memoryBytes: 0,
    deadline: 100,
    minimumExecutionMs: 0,
    signal: new AbortController().signal,
  },
}
describe("allocator admission adapter", () => {
  it("adds pending full disk charge to the allocator's candidate outside requirement", async () => {
    const read = vi.fn(async () => true)
    expect(
      await createAdmissionDiskProbe(
        { readAdmissionHeadroom: read },
        async () => 10,
      )(snapshot),
    ).toBe(true)
    expect(read).toHaveBeenCalledWith(35)
  })
  it("rejects unknown and overflowing inputs", async () => {
    await expect(
      createAdmissionDiskProbe({}, async () => 0)(snapshot),
    ).rejects.toThrow()
    await expect(
      createAdmissionDiskProbe(
        { readAdmissionHeadroom: async () => true },
        async () => Number.MAX_SAFE_INTEGER,
      )(snapshot),
    ).rejects.toThrow()
  })
  it("never treats an aggregate containing a disk refusal as clean", () => {
    const refusal = new InsufficientHostDiskSpaceError(0, 1)
    expect(isCleanDiskShortage(refusal)).toBe(true)
    expect(
      isCleanDiskShortage(new AggregateError([refusal, new Error("cleanup")])),
    ).toBe(false)
  })
})
