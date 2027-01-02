import type { AdmissionSnapshot } from "../resourceAdmission"
import {
  InsufficientHostDiskSpaceError,
  type SandboxDiskManager,
} from "./sandboxDisk"

/**
 * The allocator adds one candidate image itself. Pending bytes must include
 * each other locally granted image AND its outside bytes until allocate returns.
 * This read does not replace either of the allocator's locked checks.
 */
export function createAdmissionDiskProbe(
  disk: Pick<SandboxDiskManager, "readAdmissionHeadroom">,
  expectedOutsideBytes: () => Promise<number>,
): (snapshot: AdmissionSnapshot) => Promise<boolean> {
  return async (snapshot) => {
    if (!disk.readAdmissionHeadroom)
      throw new Error("Disk admission unavailable")
    const outside = await expectedOutsideBytes()
    const pending = snapshot.pendingDiskBytes
    if (
      !Number.isSafeInteger(outside) ||
      outside < 0 ||
      !Number.isSafeInteger(pending) ||
      pending < 0 ||
      !Number.isSafeInteger(outside + pending)
    ) {
      throw new RangeError("Invalid disk admission quantity")
    }
    return disk.readAdmissionHeadroom(outside + pending)
  }
}

/** Only the unwrapped typed refusal proves that allocation cleanup succeeded. */
export function isCleanDiskShortage(error: unknown): boolean {
  return error instanceof InsufficientHostDiskSpaceError
}
