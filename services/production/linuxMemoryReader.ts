import { constants } from "node:fs"
import { open } from "node:fs/promises"
import { MemoryProbeError, type MemoryReadPort } from "./resourceMemoryProbe"

/** Created only when admission is explicitly enabled. */
export function createLinuxMemoryReader(
  platform: NodeJS.Platform = process.platform,
): MemoryReadPort {
  if (platform !== "linux") throw new MemoryProbeError("unsupported")
  return {
    async read(file) {
      const allowed =
        file === "/proc/meminfo" ||
        file === "/proc/self/cgroup" ||
        file === "/proc/self/mountinfo" ||
        file === "/sys/fs/cgroup/cgroup.controllers" ||
        /^\/sys\/fs\/cgroup(?:\/[A-Za-z0-9_.:@-]+)*\/memory\.(?:current|max)$/.test(
          file,
        )
      if (
        !allowed ||
        file.split("/").some((segment) => segment === "." || segment === "..")
      )
        throw new MemoryProbeError("malformed")
      const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        const buffer = Buffer.alloc(65_537)
        let total = 0
        while (total < buffer.length) {
          const { bytesRead } = await handle.read(
            buffer,
            total,
            buffer.length - total,
            null,
          )
          if (bytesRead === 0) break
          total += bytesRead
        }
        if (total === buffer.length) throw new MemoryProbeError("overflow")
        return buffer.subarray(0, total).toString("utf8")
      } finally {
        await handle.close()
      }
    },
  }
}
