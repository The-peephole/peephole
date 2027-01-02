import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  ResourceAdmissionGate,
  type AdmissionClock,
  type AdmissionSnapshot,
} from "../services/preview-worker/resourceAdmission"

const clock: AdmissionClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
}
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}
const req = (signal = new AbortController().signal) => ({
  diskBytes: 10,
  memoryBytes: 10,
  deadline: Date.now() + 1000,
  minimumExecutionMs: 100,
  signal,
})
const create = (
  disk: (s: AdmissionSnapshot) => Promise<boolean> = async () => true,
  memory: (s: AdmissionSnapshot) => Promise<boolean> = async () => true,
) =>
  new ResourceAdmissionGate({ disk, memory }, clock, {
    pollMs: 20,
    probeTimeoutMs: 30,
  })
beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(0)
})
afterEach(() => vi.useRealTimers())

describe("resource admission", () => {
  it("serializes grants and accounts pending disk and future memory until release", async () => {
    const gate = create(
      async (s) => s.pendingDiskBytes + s.request.diskBytes <= 10,
      async (s) => s.reservedMemoryBytes + s.request.memoryBytes <= 10,
    )
    const first = await gate.acquire(req())
    const second = gate.acquire(req())
    let granted = false
    void second.then(() => {
      granted = true
    })
    await flush()
    expect(granted).toBe(false)
    first.markDiskDurable()
    await flush()
    expect(granted).toBe(false)
    first.release(true)
    const token = await second
    token.release(true)
    expect(() => token.release(true)).toThrow()
    expect(() => first.markDiskDurable()).toThrow()
  })

  it("preserves FIFO, removes cancelled tickets, and wakes on release", async () => {
    const gate = create(async (s) => s.pendingDiskBytes === 0)
    const first = await gate.acquire(req())
    const cancel = new AbortController()
    const second = gate.acquire(req(cancel.signal))
    const rejected = expect(second).rejects.toMatchObject({ reason: "aborted" })
    const order: number[] = []
    const third = gate.acquire(req()).then((t) => {
      order.push(3)
      return t
    })
    const fourth = gate.acquire(req()).then((t) => {
      order.push(4)
      return t
    })
    cancel.abort()
    await rejected
    first.release(true)
    const t = await third
    expect(order).toEqual([3])
    t.release(true)
    const u = await fourth
    expect(order).toEqual([3, 4])
    u.release(true)
  })

  it("bounds waiting and minimum execution time and never resets the deadline", async () => {
    const gate = create(async () => false)
    const result = gate.acquire(req())
    const rejected = expect(result).rejects.toMatchObject({ reason: "timeout" })
    await vi.advanceTimersByTimeAsync(900)
    await rejected
  })

  it("discards a late probe after cancellation and bounds blocked probes", async () => {
    let complete!: (value: boolean) => void
    let calls = 0
    const gate = create(() => {
      calls++
      return calls === 1
        ? new Promise((resolve) => {
            complete = resolve
          })
        : Promise.resolve(true)
    })
    const controller = new AbortController()
    const first = gate.acquire(req(controller.signal))
    const rejected = expect(first).rejects.toMatchObject({ reason: "aborted" })
    const second = gate.acquire(req())
    controller.abort()
    await rejected
    complete(true)
    await flush()
    const token = await second
    token.release(true)
  })

  it("closes on a stuck probe without launching unbounded probes", async () => {
    const disk = vi.fn(() => new Promise<boolean>(() => undefined))
    const gate = create(disk)
    const pending = expect(gate.acquire(req())).rejects.toMatchObject({
      reason: "closed",
    })
    await vi.advanceTimersByTimeAsync(30)
    await pending
    expect(disk).toHaveBeenCalledTimes(1)
    await expect(gate.acquire(req())).rejects.toMatchObject({
      reason: "closed",
    })
  })

  it("fails closed on unknown probes, uncertain cleanup and shutdown", async () => {
    const gate = create(async () => {
      throw new Error("unknown")
    })
    const pending = gate.acquire(req())
    const rejected = expect(pending).rejects.toMatchObject({ reason: "closed" })
    await flush()
    gate.close()
    await rejected
    await expect(gate.acquire(req())).rejects.toMatchObject({
      reason: "closed",
    })
    const gate2 = create()
    const token = await gate2.acquire(req())
    token.release(false)
    await expect(gate2.acquire(req())).rejects.toMatchObject({
      reason: "closed",
    })
  })

  it("rejects invalid sizes and transition misuse", async () => {
    const gate = create()
    expect(() => gate.acquire({ ...req(), diskBytes: -1 })).toThrow(RangeError)
    expect(() =>
      gate.acquire({ ...req(), memoryBytes: Number.MAX_SAFE_INTEGER + 1 }),
    ).toThrow(RangeError)
    const token = await gate.acquire(req())
    token.markDiskDurable()
    expect(() => token.markDiskDurable()).toThrow()
    token.release(true)
  })
})
