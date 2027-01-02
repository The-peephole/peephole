import path from "node:path"

export type MemoryProbeFailure =
  | "unavailable"
  | "missing"
  | "permission"
  | "malformed"
  | "overflow"
  | "unsupported"
export class MemoryProbeError extends Error {
  constructor(readonly reason: MemoryProbeFailure) {
    super(`Memory probe: ${reason}`)
    this.name = "MemoryProbeError"
  }
}
export interface MemoryReadPort {
  read(path: string): Promise<string>
}
export interface MemoryHeadroom {
  guestAvailableBytes: number
  cgroupAvailableBytes: number | null
  effectiveBytes: number
}
const MOUNT = "/sys/fs/cgroup"

/** Only fixed proc paths and validated descendants of the cgroup v2 mount are read. */
export async function readMemoryHeadroom(
  reader: MemoryReadPort,
): Promise<MemoryHeadroom> {
  const [meminfo, membership, mountinfo] = await readAll(reader, [
    "/proc/meminfo",
    "/proc/self/cgroup",
    "/proc/self/mountinfo",
  ])
  if (
    meminfo === undefined ||
    membership === undefined ||
    mountinfo === undefined
  )
    throw new MemoryProbeError("unavailable")
  const guestAvailableBytes = parseMemAvailable(meminfo)
  const group = parseMembership(membership)
  const root = parseMountRoot(mountinfo)
  // A subtree mount hides limiting ancestors; a partial view cannot prove headroom.
  if (root !== "/") throw new MemoryProbeError("unsupported")
  const rootParts = segments(root)
  const groupParts = segments(group)
  if (rootParts.some((part, i) => groupParts[i] !== part))
    throw new MemoryProbeError("unsupported")
  const relative = groupParts.slice(rootParts.length)
  if (relative.length > 128) throw new MemoryProbeError("unsupported")
  let cgroupAvailableBytes: number | null = null
  for (let depth = relative.length; depth >= 0; depth--) {
    const directory = path.posix.join(MOUNT, ...relative.slice(0, depth))
    const pair = await Promise.allSettled([
      read(reader, `${directory}/memory.current`),
      read(reader, `${directory}/memory.max`),
    ])
    if (
      depth === 0 &&
      pair.every(
        (result) =>
          result.status === "rejected" &&
          result.reason instanceof MemoryProbeError &&
          result.reason.reason === "missing",
      )
    ) {
      const controllers = await read(reader, `${MOUNT}/cgroup.controllers`)
      if (!controllers.trim().split(/\s+/).includes("memory"))
        throw new MemoryProbeError("unsupported")
      continue // the actual root cgroup has no memory.max/current interface
    }
    const [currentText, maxText] = pair.map((result) => {
      if (result.status === "rejected") throw result.reason
      return result.value
    })
    if (currentText === undefined || maxText === undefined)
      throw new MemoryProbeError("unavailable")
    const current = parseBytes(currentText)
    const max = maxText.trim() === "max" ? null : parseBytes(maxText)
    if (max !== null) {
      const available = Math.max(0, max - current)
      cgroupAvailableBytes =
        cgroupAvailableBytes === null
          ? available
          : Math.min(cgroupAvailableBytes, available)
    }
  }
  return {
    guestAvailableBytes,
    cgroupAvailableBytes,
    effectiveBytes: Math.min(
      guestAvailableBytes,
      cgroupAvailableBytes ?? guestAvailableBytes,
    ),
  }
}

async function readAll(
  reader: MemoryReadPort,
  files: string[],
): Promise<string[]> {
  const results = await Promise.allSettled(
    files.map((file) => read(reader, file)),
  )
  return results.map((result) => {
    if (result.status === "rejected") throw result.reason
    return result.value
  })
}

async function read(reader: MemoryReadPort, file: string): Promise<string> {
  try {
    return await reader.read(file)
  } catch (error) {
    if (error instanceof MemoryProbeError) throw error
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? error.code
        : undefined
    throw new MemoryProbeError(
      code === "EACCES" || code === "EPERM"
        ? "permission"
        : code === "ENOENT"
          ? "missing"
          : "unavailable",
    )
  }
}
function parseBytes(text: string): number {
  const value = text.trim()
  if (!/^(0|[1-9][0-9]*)$/.test(value)) throw new MemoryProbeError("malformed")
  const result = Number(value)
  if (!Number.isSafeInteger(result)) throw new MemoryProbeError("overflow")
  return result
}
function parseMemAvailable(text: string): number {
  const matches = [...text.matchAll(/^MemAvailable:\s*([0-9]+)\s+kB\s*$/gm)]
  if (matches.length !== 1 || matches[0]?.[1] === undefined)
    throw new MemoryProbeError("malformed")
  const kb = parseBytes(matches[0][1])
  const bytes = kb * 1024
  if (!Number.isSafeInteger(bytes)) throw new MemoryProbeError("overflow")
  return bytes
}
function parseMembership(text: string): string {
  const rows = text.split("\n").filter((line) => line.startsWith("0::"))
  if (rows.length !== 1) throw new MemoryProbeError("unsupported")
  const group = rows[0]?.slice(3)
  if (group === undefined) throw new MemoryProbeError("malformed")
  segments(group)
  return group
}
function parseMountRoot(text: string): string {
  const roots: string[] = []
  for (const line of text.split("\n")) {
    const [left, right] = line.split(" - ")
    if (!left || !right || right.split(" ")[0] !== "cgroup2") continue
    const fields = left.split(" ")
    if (fields[4] !== MOUNT || fields[3] === undefined) continue
    roots.push(fields[3])
  }
  if (roots.length !== 1 || roots[0] === undefined)
    throw new MemoryProbeError("unsupported")
  segments(roots[0])
  return roots[0]
}
function segments(value: string): string[] {
  if (!value.startsWith("/") || value.includes("\\") || value.includes("\0"))
    throw new MemoryProbeError("malformed")
  if (value === "/") return []
  const parts = value.slice(1).split("/")
  if (
    parts.some(
      (part) =>
        part === "" ||
        part === "." ||
        part === ".." ||
        !/^[A-Za-z0-9_.:@-]+$/.test(part),
    )
  )
    throw new MemoryProbeError("malformed")
  return parts
}
