import { describe, expect, it, vi } from "vitest"
import { createProductionResourceAdmission } from "../services/production/resourceAdmissionRuntime"
import { readProductionConfig } from "../services/production/config"
import type { MemoryReadPort } from "../services/production/resourceMemoryProbe"

const env = {
  PEEPHOLE_RESOURCE_ADMISSION: "1",
  PEEPHOLE_RESOURCE_HOST_RESERVE_BYTES: "1073741824",
  PEEPHOLE_RESOURCE_FUTURE_GROWTH_BYTES: "268435456",
  PEEPHOLE_RESOURCE_WAIT_MS: "30000",
  PEEPHOLE_RESOURCE_MIN_EXECUTION_MS: "90000",
}
const reader: MemoryReadPort = {
  read: async (file) => {
    const files: Record<string, string> = {
      "/proc/meminfo": "MemAvailable: 8388608 kB\n",
      "/proc/self/cgroup": "0::/\n",
      "/proc/self/mountinfo":
        "42 21 0:28 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n",
      "/sys/fs/cgroup/memory.current": "0",
      "/sys/fs/cgroup/memory.max": "max",
    }
    const result = files[file]
    if (result === undefined) throw new Error("unexpected read")
    return result
  },
}
describe("resource admission configuration and composition", () => {
  it("defaults off and makes no reads or probes", async () => {
    const makeReader = vi.fn(() => reader)
    const outside = vi.fn(async () => 10)
    const read = vi.fn(async () => true)
    expect(
      await createProductionResourceAdmission({
        config: readProductionConfig({}).resourceAdmission,
        disk: { readAdmissionHeadroom: read },
        expectedOutsideBytes: outside,
        hardLimitBytes: 20,
        makeReader,
      }),
    ).toBeUndefined()
    expect(makeReader).not.toHaveBeenCalled()
    expect(outside).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()
  })
  it("requires every policy explicitly and validates bounds", () => {
    expect(readProductionConfig(env).resourceAdmission).toMatchObject({
      enabled: true,
      waitBudgetMs: 30000,
    })
    for (const key of Object.keys(env).filter(
      (x) => x !== "PEEPHOLE_RESOURCE_ADMISSION",
    )) {
      const input: Record<string, string> = { ...env }
      delete input[key]
      expect(() => readProductionConfig(input)).toThrow()
    }
    expect(() =>
      readProductionConfig({ ...env, PEEPHOLE_RESOURCE_ADMISSION: "yes" }),
    ).toThrow()
    expect(() =>
      readProductionConfig({ ...env, PEEPHOLE_RESOURCE_WAIT_MS: "999999" }),
    ).toThrow()
    expect(() =>
      readProductionConfig({
        ...env,
        PEEPHOLE_RESOURCE_WAIT_MS: "100000",
        PEEPHOLE_RESOURCE_MIN_EXECUTION_MS: "90000",
      }),
    ).toThrow()
  })
  it("uses the allocator rule and future growth allowance and closes on shutdown", async () => {
    const disk = vi.fn(async () => true)
    const admission = await createProductionResourceAdmission({
      config: readProductionConfig(env).resourceAdmission,
      disk: { readAdmissionHeadroom: disk },
      expectedOutsideBytes: async () => 10,
      hardLimitBytes: 20,
      makeReader: () => reader,
    })
    expect(admission).toBeDefined()
    if (!admission) throw new Error("missing admission")
    expect(admission.diskBytes).toBe(30)
    const request = {
      diskBytes: 30,
      memoryBytes: admission.memoryBytes,
      deadline: admission.now() + 10000,
      minimumExecutionMs: 0,
      signal: new AbortController().signal,
    }
    const token = await admission.gate.acquire(request)
    expect(disk).toHaveBeenCalledWith(10)
    admission.gate.close()
    expect(() => token.assertCanAllocate()).toThrow()
    token.release(true)
  })
  it("fails startup on unsupported or unreadable probes", async () => {
    const config = readProductionConfig(env).resourceAdmission
    await expect(
      createProductionResourceAdmission({
        config,
        disk: {},
        expectedOutsideBytes: async () => 10,
        hardLimitBytes: 20,
        makeReader: () => reader,
      }),
    ).rejects.toThrow()
    await expect(
      createProductionResourceAdmission({
        config,
        disk: { readAdmissionHeadroom: async () => true },
        expectedOutsideBytes: async () => 10,
        hardLimitBytes: 20,
        makeReader: () => ({
          read: async () => {
            throw new Error("unavailable")
          },
        }),
      }),
    ).rejects.toThrow()
  })
})
