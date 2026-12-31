import { describe, expect, it } from "vitest"

import {
  MAINTENANCE_TASKS,
  reapedCount,
  trackMaintenance,
  type MaintenanceObserver,
  type MaintenanceResult,
  type MaintenanceTask,
} from "../services/shared/maintenanceObserver"
import { temporaryDatabaseMaintenanceTasks } from "../services/production/temporaryDatabaseRuntime"
import { userEnvironmentMaintenanceTasks } from "../services/production/userEnvironmentRuntime"

function recorder() {
  const runs: Array<[MaintenanceTask, MaintenanceResult]> = []
  const reaped: Array<[MaintenanceTask, number]> = []
  const observer: MaintenanceObserver = {
    ran: (task, result) => void runs.push([task, result]),
    reaped: (task, count) => void reaped.push([task, count]),
  }
  return { observer, runs, reaped }
}

describe("reapedCount: only what a reaper reports it removed", () => {
  it("counts a list of removed ids and a count, and nothing else", () => {
    expect(reapedCount(["a", "b", "c"])).toBe(3)
    expect(reapedCount([])).toBe(0)
    expect(reapedCount(0)).toBe(0)
    expect(reapedCount(7)).toBe(7)
    for (const unmeasured of [
      undefined,
      null,
      "3",
      -1,
      1.5,
      Number.NaN,
      {},
      true,
    ])
      expect(reapedCount(unmeasured)).toBeUndefined()
  })
})

describe("trackMaintenance", () => {
  it("returns the very same promise when there is no observer", () => {
    const promise = Promise.resolve(["x"])
    expect(trackMaintenance(undefined, "container", promise)).toBe(promise)
  })

  it("records an ok run and the number of items removed, and passes the value on untouched", async () => {
    const { observer, runs, reaped } = recorder()
    const value = ["bundle-1", "bundle-2"]
    await expect(
      trackMaintenance(observer, "container", Promise.resolve(value)),
    ).resolves.toBe(value)
    expect(runs).toEqual([["container", "ok"]])
    expect(reaped).toEqual([["container", 2]])
  })

  it("an ok run that removed nothing counts a run and a real zero removal", async () => {
    const { observer, runs, reaped } = recorder()
    await trackMaintenance(observer, "secret", Promise.resolve([]))
    expect(runs).toEqual([["secret", "ok"]])
    expect(reaped).toEqual([["secret", 0]])
  })

  it("a reaper that returns nothing (the network reaper) is a run, never a removal count of 0", async () => {
    const { observer, runs, reaped } = recorder()
    await trackMaintenance(observer, "network", Promise.resolve(undefined))
    expect(runs).toEqual([["network", "ok"]])
    expect(reaped).toEqual([])
    const explicit = recorder()
    await trackMaintenance(
      explicit.observer,
      "network",
      Promise.resolve([1, 2]),
      { reaped: () => undefined },
    )
    expect(explicit.reaped).toEqual([])
  })

  it("a rejected task is an error run with no removal count, and the same error reaches the caller", async () => {
    const { observer, runs, reaped } = recorder()
    const failure = new Error("could not reconcile")
    await expect(
      trackMaintenance(observer, "container", Promise.reject(failure)),
    ).rejects.toBe(failure)
    expect(runs).toEqual([["container", "error"]])
    // a reaper that removes some and then throws reports no partial progress: nothing is invented
    expect(reaped).toEqual([])
  })

  it("a task that swallows its own failure (the cache purge) can say so: error, and its 0 is not a removal", async () => {
    const { observer, runs, reaped } = recorder()
    await trackMaintenance(observer, "cache_purge", Promise.resolve(0), {
      result: () => "error",
    })
    expect(runs).toEqual([["cache_purge", "error"]])
    expect(reaped).toEqual([])
    const fine = recorder()
    await trackMaintenance(fine.observer, "cache_purge", Promise.resolve(12), {
      result: () => "ok",
    })
    expect(fine.runs).toEqual([["cache_purge", "ok"]])
    expect(fine.reaped).toEqual([["cache_purge", 12]])
  })

  it("an observer that throws changes neither the value nor the rejection", async () => {
    const broken: MaintenanceObserver = {
      ran: () => {
        throw new Error("observer broke")
      },
      reaped: () => {
        throw new Error("observer broke")
      },
    }
    await expect(
      trackMaintenance(broken, "container", Promise.resolve(["a"])),
    ).resolves.toEqual(["a"])
    const failure = new Error("task failed")
    await expect(
      trackMaintenance(broken, "container", Promise.reject(failure)),
    ).rejects.toBe(failure)
  })

  it("Promise.all of tracked tasks behaves exactly like untracked: same values, same first rejection, every task still recorded", async () => {
    const { observer, runs } = recorder()
    const make = () => [
      Promise.resolve(["a"]),
      Promise.resolve(3),
      Promise.reject(new Error("middle failed")),
      new Promise<string[]>((resolve) =>
        setTimeout(() => resolve(["late"]), 20),
      ),
    ]
    const plain = await Promise.all(
      make().map((p) => p.catch((e: Error) => e.message)),
    )
    const tasks: MaintenanceTask[] = [
      "container",
      "secret",
      "artifact_host",
      "user_env",
    ]
    const tracked = make().map((p, i) =>
      trackMaintenance<unknown>(observer, tasks[i] as MaintenanceTask, p),
    )
    await expect(Promise.all(tracked)).rejects.toThrow("middle failed")
    await new Promise((resolve) => setTimeout(resolve, 60))
    // the slow task finished after Promise.all had already rejected, and is recorded all the same
    expect(runs.map(([task, result]) => `${task}:${result}`).sort()).toEqual([
      "artifact_host:error",
      "container:ok",
      "secret:ok",
      "user_env:ok",
    ])
    expect(plain).toEqual([["a"], 3, "middle failed", ["late"]])
  })

  it("covers the nine tasks of the tick", () => {
    expect([...MAINTENANCE_TASKS]).toEqual([
      "container",
      "network",
      "secret",
      "artifact_host",
      "cache_purge",
      "database",
      "credential",
      "user_env",
      "user_env_sweep",
    ])
  })
})

describe("the order of the helper arrays that production names by index", () => {
  it("temporaryDatabaseMaintenanceTasks returns [database reaper, credential reaper], and nothing when disabled", async () => {
    expect(temporaryDatabaseMaintenanceTasks(null)).toEqual([])
    const runtime = {
      orphanReaper: {
        reap: () => Promise.resolve("database-reaper"),
        reapAll: () => Promise.resolve(),
      },
      credentialOrphanReaper: {
        reap: () => Promise.resolve("credential-reaper"),
        reapAll: () => Promise.resolve(),
      },
    }
    const tasks = temporaryDatabaseMaintenanceTasks(runtime as never)
    expect(await Promise.all(tasks)).toEqual([
      "database-reaper",
      "credential-reaper",
    ])
  })
  it("userEnvironmentMaintenanceTasks returns [reaper, broker sweep], and nothing when disabled", async () => {
    expect(
      userEnvironmentMaintenanceTasks({ enabled: false } as never),
    ).toEqual([])
    const runtime = {
      enabled: true,
      orphanReaper: { reap: () => Promise.resolve(["env-reaper"]) },
      broker: { sweepExpired: () => 4 },
    }
    const tasks = userEnvironmentMaintenanceTasks(runtime as never)
    expect(await Promise.all(tasks)).toEqual([["env-reaper"], 4])
  })
})
