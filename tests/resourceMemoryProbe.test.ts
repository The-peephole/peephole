import { describe, expect, it, vi } from "vitest"
import {
  readMemoryHeadroom,
  type MemoryReadPort,
} from "../services/production/resourceMemoryProbe"
import { createLinuxMemoryReader } from "../services/production/linuxMemoryReader"

function fixture(overrides: Record<string, string> = {}) {
  const files: Record<string, string> = {
    "/proc/meminfo": "MemTotal: 999999 kB\nMemAvailable: 5000 kB\n",
    "/proc/self/cgroup": "0::/tenant/worker\n",
    "/proc/self/mountinfo":
      "42 21 0:28 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n",
    "/sys/fs/cgroup/memory.current": "2000000\n",
    "/sys/fs/cgroup/memory.max": "max\n",
    "/sys/fs/cgroup/tenant/memory.current": "1500000\n",
    "/sys/fs/cgroup/tenant/memory.max": "3000000\n",
    "/sys/fs/cgroup/tenant/worker/memory.current": "400000\n",
    "/sys/fs/cgroup/tenant/worker/memory.max": "max\n",
    ...overrides,
  }
  const read = vi.fn<MemoryReadPort["read"]>(async (file) => {
    const value = files[file]
    if (value === undefined)
      throw Object.assign(new Error("missing"), { code: "ENOENT" })
    return value
  })
  return { read }
}

describe("memory admission probe", () => {
  it("takes the tightest ancestor limit and guest availability", async () => {
    const reader = fixture()
    expect(await readMemoryHeadroom(reader)).toEqual({
      guestAvailableBytes: 5120000,
      cgroupAvailableBytes: 1500000,
      effectiveBytes: 1500000,
    })
    expect(reader.read).toHaveBeenCalledWith(
      "/sys/fs/cgroup/tenant/worker/memory.current",
    )
    expect(reader.read).toHaveBeenCalledWith("/sys/fs/cgroup/memory.max")
  })
  it("reports an unlimited hierarchy explicitly", async () => {
    const result = await readMemoryHeadroom(
      fixture({ "/sys/fs/cgroup/tenant/memory.max": "max" }),
    )
    expect(result.cgroupAvailableBytes).toBeNull()
    expect(result.effectiveBytes).toBe(5120000)
  })
  it("refuses a subtree mount that hides limiting ancestors", async () => {
    const f = fixture({
      "/proc/self/mountinfo":
        "42 21 0:28 /tenant /sys/fs/cgroup rw - cgroup2 cgroup rw\n",
      "/sys/fs/cgroup/worker/memory.current": "1",
      "/sys/fs/cgroup/worker/memory.max": "10",
    })
    await expect(readMemoryHeadroom(f)).rejects.toMatchObject({
      reason: "unsupported",
    })
    expect(f.read).not.toHaveBeenCalledWith("/sys/fs/cgroup/tenant/memory.max")
  })
  it.each([
    ["malformed", { "/proc/meminfo": "MemAvailable: nope kB\n" }],
    ["overflow", { "/proc/meminfo": "MemAvailable: 99999999999999999 kB\n" }],
    ["malformed", { "/sys/fs/cgroup/tenant/memory.max": "-1" }],
    ["overflow", { "/sys/fs/cgroup/tenant/memory.max": "99999999999999999" }],
    ["malformed", { "/proc/self/cgroup": "0::/../tmp\n" }],
    ["unsupported", { "/proc/self/mountinfo": "no cgroup2" }],
    ["unsupported", { "/proc/self/cgroup": "1:memory:/tenant\n" }],
  ])("rejects %s input", async (reason, values) => {
    await expect(readMemoryHeadroom(fixture(values))).rejects.toMatchObject({
      reason,
    })
  })
  it("distinguishes permission and missing data", async () => {
    for (const [code, reason] of [
      ["EACCES", "permission"],
      ["ENOENT", "missing"],
    ]) {
      await expect(
        readMemoryHeadroom({
          read: async () => {
            throw Object.assign(new Error("x"), { code })
          },
        }),
      ).rejects.toMatchObject({ reason })
    }
  })
  it("recognizes absent root-only memory files when the memory controller exists", async () => {
    const base = fixture()
    const reader: MemoryReadPort = {
      read: async (file) => {
        if (file === "/sys/fs/cgroup/cgroup.controllers")
          return "cpu memory pids"
        if (
          file === "/sys/fs/cgroup/memory.current" ||
          file === "/sys/fs/cgroup/memory.max"
        )
          throw Object.assign(new Error("missing"), { code: "ENOENT" })
        return base.read(file)
      },
    }
    expect((await readMemoryHeadroom(reader)).cgroupAvailableBytes).toBe(
      1500000,
    )
  })
  it("does not settle a failed read batch while a sibling is still pending", async () => {
    let release!: (value: string) => void
    const pending = new Promise<string>((resolve) => {
      release = resolve
    })
    const reader: MemoryReadPort = {
      read: (file) =>
        file === "/proc/meminfo"
          ? Promise.reject(new Error("bad"))
          : file === "/proc/self/cgroup"
            ? pending
            : Promise.resolve("invalid"),
    }
    let settled = false
    const result = readMemoryHeadroom(reader).catch(() => {
      settled = true
    })
    for (let i = 0; i < 10; i++) await Promise.resolve()
    expect(settled).toBe(false)
    release("0::/\n")
    await result
    expect(settled).toBe(true)
  })
  it("rejects unsupported OS and refuses paths outside the fixed allowlist", async () => {
    expect(() => createLinuxMemoryReader("win32")).toThrowError(
      expect.objectContaining({ reason: "unsupported" }),
    )
    const reader = createLinuxMemoryReader("linux")
    await expect(reader.read("/tmp/scratch")).rejects.toMatchObject({
      reason: "malformed",
    })
    await expect(
      reader.read("/sys/fs/cgroup/../secret/memory.max"),
    ).rejects.toMatchObject({ reason: "malformed" })
  })
})
