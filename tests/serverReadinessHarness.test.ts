import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import {
  LoopbackSandboxDiskManager,
  MIN_SANDBOX_DISK_LIMIT_BYTES,
} from "../services/preview-worker/gvisor/sandboxDisk"
import type { ProcessRunner } from "../services/preview-worker/gvisor/processRunner"
import {
  READINESS_CHECK_NAMES,
  READINESS_REAL_GATE,
  SIGTERM_LOG_LINE,
  childPathWith,
  classifyDiskCondition,
  classifyR0,
  classifyR1,
  classifyCleanup,
  classifyR2,
  classifyR2Final,
  classifyR3,
  computeDiskReserve,
  diskConditions,
  findRunscDirectory,
  formatReadinessEvidence,
  hasShutdownReadinessLine,
  isHealthzContract,
  isReadyzContract,
  parseReadinessLine,
  probeEndpoint,
  readinessTimeline,
  runscContainerCount,
  realServerReadinessEnabled,
  type DiskSnapshot,
  type ProbeOutcome,
  type R3Request,
  type ResidueCounts,
} from "./support/serverReadinessHarness"

const MIB = 1024 * 1024
const GIB = 1024 * MIB

const http = (status: number, json: unknown): ProbeOutcome => ({
  kind: "http",
  status,
  json,
})
const ready = http(200, { ready: true })
const notReady = http(503, { ready: false })
const healthz = http(200, { ok: true })
const READY_LINE = "[peephole] readiness: ready"
const DISK_LINE = "[peephole] readiness: not ready (disk)"
const SHUTDOWN_LINE = "[peephole] readiness: not ready (shutting down)"

const cleanResidue: ResidueCounts = {
  bundles: 0,
  networkLeases: 0,
  generatedSecrets: 0,
  databaseCredentials: 0,
  userEnvironment: 0,
  containers: 0,
  newMounts: 0,
  namespaces: 0,
  links: 0,
  firewallRules: 0,
}

describe("gate", () => {
  const all = {
    PEEPHOLE_REAL_GVISOR_TESTS: "1",
    PEEPHOLE_M12_REAL_GVISOR_TESTS: "1",
    PEEPHOLE_B2_REAL_SERVER_CRASH: "1",
    [READINESS_REAL_GATE]: "1",
  }
  it("needs the readiness gate on top of the B2 and M12 gates, exactly '1', on Linux", () => {
    expect(realServerReadinessEnabled(all, "linux")).toBe(true)
    expect(realServerReadinessEnabled(all, "win32")).toBe(false)
    for (const value of ["0", "true", "yes", "", " 1", "1 "])
      expect(
        realServerReadinessEnabled(
          { ...all, [READINESS_REAL_GATE]: value },
          "linux",
        ),
      ).toBe(false)
    const { [READINESS_REAL_GATE]: _omitted, ...without } = all
    void _omitted
    expect(realServerReadinessEnabled(without, "linux")).toBe(false)
  })
  it("is not implied by the crash-run gates alone", () => {
    for (const gate of [
      "PEEPHOLE_REAL_GVISOR_TESTS",
      "PEEPHOLE_M12_REAL_GVISOR_TESTS",
      "PEEPHOLE_B2_REAL_SERVER_CRASH",
    ])
      expect(realServerReadinessEnabled({ ...all, [gate]: "0" }, "linux")).toBe(
        false,
      )
    expect(realServerReadinessEnabled({}, "linux")).toBe(false)
  })
})

describe("server output parsing (allowlist)", () => {
  it("accepts exactly the three documented readiness shapes", () => {
    expect(parseReadinessLine(READY_LINE)).toEqual({ kind: "ready" })
    expect(parseReadinessLine(SHUTDOWN_LINE)).toEqual({ kind: "shutting-down" })
    expect(parseReadinessLine(DISK_LINE)).toEqual({
      kind: "not-ready",
      names: ["disk"],
    })
    expect(
      parseReadinessLine(
        "[peephole] readiness: not ready (database,workers.static)",
      ),
    ).toEqual({ kind: "not-ready", names: ["database", "workers.static"] })
    for (const name of READINESS_CHECK_NAMES)
      expect(
        parseReadinessLine(`[peephole] readiness: not ready (${name})`),
      ).toEqual({ kind: "not-ready", names: [name] })
  })
  it("treats any other token as MALFORMED (path, size, id, extra text, unknown name)", () => {
    for (const line of [
      "[peephole] readiness: not ready (disk, 123 bytes)",
      "[peephole] readiness: not ready (/var/lib/peephole)",
      "[peephole] readiness: not ready (worker-1f3a)",
      "[peephole] readiness: not ready ()",
      "[peephole] readiness: not ready (Disk)",
      "[peephole] readiness: not ready (shutting down) extra",
      "[peephole] readiness: ready now",
      "[peephole] readiness: ",
      "[peephole] readiness: not ready (disk,)",
    ])
      expect(parseReadinessLine(line)).toBe("MALFORMED")
  })
  it("ignores unrelated lines", () => {
    for (const line of [
      "[peephole] preview API listening on http://127.0.0.1:1",
      SIGTERM_LOG_LINE,
      "",
      "readiness: ready",
    ])
      expect(parseReadinessLine(line)).toBe("NOT_A_READINESS_LINE")
  })
  it("builds a timeline with the SIGTERM index and counts malformed lines", () => {
    const timeline = readinessTimeline([
      "x",
      READY_LINE,
      SHUTDOWN_LINE,
      SIGTERM_LOG_LINE,
      "[peephole] readiness: junk",
    ])
    expect(timeline.events.map((e) => [e.index, e.event.kind])).toEqual([
      [1, "ready"],
      [2, "shutting-down"],
    ])
    expect(timeline.sigtermIndex).toBe(3)
    expect(timeline.malformed).toBe(1)
    expect(hasShutdownReadinessLine([READY_LINE])).toBe(false)
    expect(hasShutdownReadinessLine([READY_LINE, SHUTDOWN_LINE])).toBe(true)
  })
})

describe("response contracts", () => {
  it("/healthz is exactly 200 {ok:true}", () => {
    expect(isHealthzContract(healthz)).toBe(true)
    for (const bad of [
      http(200, { ok: true, extra: 1 }),
      http(200, { ok: false }),
      http(200, null),
      http(200, [true]),
      http(503, { ok: true }),
      { kind: "timeout" } as const,
      { kind: "closed", reason: "refused" } as const,
    ])
      expect(isHealthzContract(bad)).toBe(false)
  })
  it("/readyz is exactly 200 {ready:true} or 503 {ready:false}", () => {
    expect(isReadyzContract(ready, true)).toBe(true)
    expect(isReadyzContract(notReady, false)).toBe(true)
    expect(isReadyzContract(notReady, true)).toBe(false)
    expect(isReadyzContract(ready, false)).toBe(false)
    for (const bad of [
      http(200, { ready: true, checks: { disk: false } }),
      http(200, { ready: "true" }),
      http(503, { ready: false, reason: "disk" }),
      http(500, { ready: false }),
      http(200, {}),
    ])
      expect(
        isReadyzContract(bad, bad.kind === "http" && bad.status === 200),
      ).toBe(false)
  })
})

describe("R0", () => {
  it("passes on the unchanged healthz answer and fails on anything else", () => {
    expect(classifyR0(healthz)).toEqual({
      verdict: "PASS",
      code: "R0_HEALTHZ_OK",
    })
    expect(classifyR0(http(200, { ok: true, extra: 1 })).verdict).toBe("FAIL")
    expect(classifyR0({ kind: "closed", reason: "refused" }).verdict).toBe(
      "FAIL",
    )
  })
})

describe("R1", () => {
  const base = {
    healthz,
    warmupAttempts: 1,
    warmupReached: true,
    soak: Array.from({ length: 30 }, () => ready),
    minSamples: 25,
    stdoutLines: ["x", READY_LINE],
  }
  it("passes on a stable ready server with exactly one ready transition", () => {
    expect(classifyR1(base)).toEqual({
      verdict: "PASS",
      code: "R1_READY_STABLE",
    })
  })
  it("tolerates a cold start that was not ready before the first 200", () => {
    expect(
      classifyR1({
        ...base,
        warmupAttempts: 3,
        stdoutLines: [DISK_LINE.replace("disk", "database"), READY_LINE],
      }).verdict,
    ).toBe("PASS")
  })
  it("fails on a single 503 or closed connection during the soak", () => {
    for (const bad of [
      notReady,
      { kind: "closed", reason: "reset" } as const,
      { kind: "timeout" } as const,
    ])
      expect(
        classifyR1({ ...base, soak: [...base.soak.slice(1), bad] }),
      ).toEqual({ verdict: "FAIL", code: "R1_NOT_READY_DURING_SOAK" })
  })
  it("fails on flapping after the first ready line, a missing ready line or an unexpected log token", () => {
    expect(
      classifyR1({ ...base, stdoutLines: [READY_LINE, DISK_LINE] }).code,
    ).toBe("R1_FLAPPING")
    expect(
      classifyR1({ ...base, stdoutLines: [READY_LINE, DISK_LINE, READY_LINE] })
        .code,
    ).toBe("R1_FLAPPING")
    expect(classifyR1({ ...base, stdoutLines: [] }).code).toBe(
      "R1_NO_READY_LOG",
    )
    expect(
      classifyR1({
        ...base,
        stdoutLines: [READY_LINE, "[peephole] readiness: not ready (/tmp/x)"],
      }).code,
    ).toBe("R1_UNEXPECTED_READINESS_LOG")
  })
  it("fails when never ready, when healthz is wrong, and is inconclusive on too few samples", () => {
    expect(classifyR1({ ...base, warmupReached: false }).code).toBe(
      "R1_NEVER_READY",
    )
    expect(classifyR1({ ...base, healthz: notReady }).code).toBe("R1_HEALTHZ")
    expect(classifyR1({ ...base, soak: base.soak.slice(0, 5) })).toEqual({
      verdict: "INCONCLUSIVE",
      code: "R1_TOO_FEW_SAMPLES",
    })
  })
})

describe("R2 disk reserve arithmetic", () => {
  const hard = GIB
  const job = 500 * MIB
  it("leaves job/2 of room at startup and job/2 of shortfall for a real job", () => {
    const free = 100 * GIB
    const result = computeDiskReserve({
      freeBytes: free,
      hardBytes: hard,
      jobBytes: job,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.marginBytes).toBe(250 * MIB)
    const conditions = diskConditions({
      freeBytes: free,
      hardBytes: hard,
      reserveBytes: result.reserveBytes,
      jobBytes: job,
    })
    expect(conditions).toEqual({ startupAdmits: true, jobRefused: true })
    expect(free - (hard + result.reserveBytes)).toBe(250 * MIB)
    expect(hard + result.reserveBytes + job - free).toBe(250 * MIB)
  })
  it.each([2 * GIB, 7 * GIB + 13, 952 * GIB, 10 ** 12])(
    "holds for free = %i",
    (free) => {
      const result = computeDiskReserve({
        freeBytes: free,
        hardBytes: hard,
        jobBytes: job,
      })
      expect(result.ok).toBe(true)
      if (!result.ok) return
      const c = diskConditions({
        freeBytes: free,
        hardBytes: hard,
        reserveBytes: result.reserveBytes,
        jobBytes: job,
      })
      expect(c.startupAdmits && c.jobRefused).toBe(true)
    },
  )
  it("is INCONCLUSIVE when the numbers do not allow it", () => {
    expect(
      computeDiskReserve({
        freeBytes: GIB + 100 * MIB,
        hardBytes: hard,
        jobBytes: job,
      }),
    ).toEqual({
      ok: false,
      result: { verdict: "INCONCLUSIVE", code: "DISK_RESERVE_NEGATIVE" },
    })
    expect(
      computeDiskReserve({
        freeBytes: 10 * GIB,
        hardBytes: hard,
        jobBytes: MIN_JOB() - 1,
      }),
    ).toEqual({
      ok: false,
      result: { verdict: "INCONCLUSIVE", code: "DISK_JOB_TOO_SMALL" },
    })
    for (const bad of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 2])
      expect(
        computeDiskReserve({ freeBytes: bad, hardBytes: hard, jobBytes: job }),
      ).toEqual({
        ok: false,
        result: { verdict: "INCONCLUSIVE", code: "DISK_INPUT_INVALID" },
      })
  })
  function MIN_JOB() {
    return 64 * MIB
  }

  describe("recheck before and after the phase", () => {
    const free = 50 * GIB
    const reserve = free - hard - job / 2
    const good: DiskSnapshot = {
      freeBytes: free,
      admitsZero: true,
      admitsJob: false,
    }
    const input = {
      hardBytes: hard,
      reserveBytes: reserve,
      jobBytes: job,
      before: good,
      after: good,
    }
    it("passes only when both conditions hold twice, by arithmetic and by the allocator rule", () => {
      expect(classifyDiskCondition(input)).toEqual({
        verdict: "PASS",
        code: "DISK_CONDITION_HELD",
      })
    })
    it("is INCONCLUSIVE when the startup condition no longer holds", () => {
      expect(
        classifyDiskCondition({
          ...input,
          after: { ...good, freeBytes: hard + reserve - 1 },
        }).code,
      ).toBe("DISK_STARTUP_NOT_ADMITTED")
    })
    it("is INCONCLUSIVE when a real job would now be admitted", () => {
      expect(
        classifyDiskCondition({
          ...input,
          before: { ...good, freeBytes: hard + reserve + job },
        }).code,
      ).toBe("DISK_JOB_NOT_REFUSED")
    })
    it("is INCONCLUSIVE when the production allocator disagrees with the arithmetic", () => {
      expect(
        classifyDiskCondition({ ...input, after: { ...good, admitsJob: true } })
          .code,
      ).toBe("DISK_ALLOCATOR_DISAGREES")
      expect(
        classifyDiskCondition({
          ...input,
          before: { ...good, admitsZero: false },
        }).code,
      ).toBe("DISK_ALLOCATOR_DISAGREES")
    })
    it("is INCONCLUSIVE when free space moved by more than job/4", () => {
      expect(
        classifyDiskCondition({
          ...input,
          after: { ...good, freeBytes: free - job / 4 - 1 },
        }).code,
      ).toBe("DISK_FREE_SPACE_MOVED")
      expect(
        classifyDiskCondition({
          ...input,
          after: { ...good, freeBytes: free - job / 4 },
        }).verdict,
      ).toBe("PASS")
    })
  })

  describe("agrees with the production allocator", () => {
    let root: string | undefined
    afterEach(async () => {
      if (root) await rm(root, { recursive: true, force: true })
      root = undefined
    })
    const neverRuns: ProcessRunner = {
      run: () => Promise.reject(new Error("no command may run")),
    }
    it("hasAdmissionHeadroom(0) is true and hasAdmissionHeadroom(job) is false with the computed reserve", async () => {
      root = await mkdtemp(path.join(os.tmpdir(), "peephole-readiness-disk-"))
      const free = 40 * GIB
      const computed = computeDiskReserve({
        freeBytes: free,
        hardBytes: GIB,
        jobBytes: job,
      })
      if (!computed.ok) throw new Error("setup")
      const disks = new LoopbackSandboxDiskManager({
        bundlesRootDir: root,
        hardLimitBytes: GIB,
        minimumHostReserveBytes: computed.reserveBytes,
        processRunner: neverRuns,
        statFilesystem: async () => ({ bavail: free, bsize: 1, ffree: 1000 }),
      })
      expect(GIB).toBeGreaterThanOrEqual(MIN_SANDBOX_DISK_LIMIT_BYTES)
      await expect(disks.hasAdmissionHeadroom(0)).resolves.toBe(true)
      await expect(disks.hasAdmissionHeadroom(job)).resolves.toBe(false)
      // the margin is real on both sides
      await expect(
        disks.hasAdmissionHeadroom(computed.marginBytes),
      ).resolves.toBe(true)
      await expect(
        disks.hasAdmissionHeadroom(computed.marginBytes + 1),
      ).resolves.toBe(false)
    })
  })
})

describe("R2 verdict", () => {
  const condition = { verdict: "PASS", code: "DISK_CONDITION_HELD" } as const
  const base = {
    condition,
    healthz,
    samples: Array.from({ length: 10 }, () => notReady),
    minSamples: 8,
    stdoutLines: [DISK_LINE],
  }
  it("passes on 503 {ready:false} with only the disk check failing", () => {
    expect(classifyR2(base)).toEqual({
      verdict: "PASS",
      code: "R2_NOT_READY_DISK",
    })
    expect(
      classifyR2({
        ...base,
        stdoutLines: [
          "[peephole] readiness: not ready (database,disk)",
          DISK_LINE,
        ],
      }).verdict,
    ).toBe("PASS")
  })
  it("never turns a failed disk computation into a verdict about readiness", () => {
    const failed = {
      verdict: "INCONCLUSIVE",
      code: "DISK_FREE_SPACE_MOVED",
    } as const
    expect(
      classifyR2({ ...base, condition: failed, samples: [ready] }),
    ).toEqual(failed)
  })
  it("fails on a 200, a wrong body, a ready transition or another failing check", () => {
    expect(
      classifyR2({ ...base, samples: [...base.samples.slice(1), ready] }).code,
    ).toBe("R2_NOT_503")
    expect(
      classifyR2({
        ...base,
        samples: [
          ...base.samples.slice(1),
          http(503, { ready: false, why: "disk" }),
        ],
      }).code,
    ).toBe("R2_NOT_503")
    expect(
      classifyR2({ ...base, stdoutLines: [READY_LINE, DISK_LINE] }).code,
    ).toBe("R2_WAS_READY")
    expect(classifyR2({ ...base, stdoutLines: [] }).code).toBe(
      "R2_NO_READINESS_LOG",
    )
    expect(
      classifyR2({
        ...base,
        stdoutLines: ["[peephole] readiness: not ready (database)"],
      }).code,
    ).toBe("R2_NOT_ONLY_DISK")
    expect(
      classifyR2({
        ...base,
        stdoutLines: ["[peephole] readiness: not ready (disk,maintenance)"],
      }).code,
    ).toBe("R2_NOT_ONLY_DISK")
    expect(
      classifyR2({
        ...base,
        stdoutLines: [DISK_LINE, "[peephole] readiness: not ready (/x)"],
      }).code,
    ).toBe("R2_UNEXPECTED_READINESS_LOG")
    expect(classifyR2({ ...base, healthz: notReady }).code).toBe("R2_HEALTHZ")
  })
  it("is INCONCLUSIVE with too few samples", () => {
    expect(
      classifyR2({ ...base, samples: base.samples.slice(0, 3) }).code,
    ).toBe("R2_TOO_FEW_SAMPLES")
  })
})

describe("R3 verdict", () => {
  const lines = [READY_LINE, SHUTDOWN_LINE, SIGTERM_LOG_LINE]
  const request = (
    afterShutdownLog: boolean,
    outcome: ProbeOutcome,
  ): R3Request => ({
    afterShutdownLog,
    outcome,
  })
  const base = {
    stdoutLines: lines,
    requests: [
      request(false, ready),
      request(true, notReady),
      request(true, { kind: "closed", reason: "refused" }),
    ],
    stopVerified: true,
    exit: { code: 0, signal: null } as const,
    residue: cleanResidue,
  }
  it("passes: ordered log, 503 or closed after the transition, clean exit, zero residue", () => {
    expect(classifyR3(base)).toMatchObject({
      verdict: "PASS",
      code: "R3_SHUTDOWN_CLEAN",
      httpDuringDrain: "OBSERVED",
      requestsAfterLog: 2,
    })
  })
  it("records NOT_OBSERVED, not a failure, when every later request found the listener closed", () => {
    expect(
      classifyR3({
        ...base,
        requests: [
          request(false, ready),
          request(true, { kind: "closed", reason: "refused" }),
        ],
      }),
    ).toMatchObject({ verdict: "PASS", httpDuringDrain: "NOT_OBSERVED" })
    expect(classifyR3({ ...base, requests: [] })).toMatchObject({
      verdict: "PASS",
      httpDuringDrain: "NOT_OBSERVED",
      requestsAfterLog: 0,
    })
  })
  it("a 200 or {ready:true} after the shutdown line is a FAIL and is never masked by later closed connections", () => {
    for (const bad of [
      ready,
      http(200, { ready: false }),
      http(503, { ready: true }),
    ])
      expect(
        classifyR3({
          ...base,
          requests: [
            request(true, bad),
            request(true, { kind: "closed", reason: "reset" }),
            request(true, { kind: "closed", reason: "refused" }),
          ],
        }),
      ).toMatchObject({ verdict: "FAIL", code: "R3_READY_AFTER_SHUTDOWN" })
  })
  it("a 200 before the harness saw the log line is allowed (the request may predate the transition)", () => {
    expect(
      classifyR3({
        ...base,
        requests: [request(false, ready), request(false, ready)],
      }).verdict,
    ).toBe("PASS")
  })
  it("fails on a wrong status after the transition", () => {
    expect(
      classifyR3({
        ...base,
        requests: [request(true, http(500, { ready: false }))],
      }).code,
    ).toBe("R3_UNEXPECTED_RESPONSE")
    expect(
      classifyR3({
        ...base,
        requests: [request(true, http(503, { ready: false, x: 1 }))],
      }).code,
    ).toBe("R3_UNEXPECTED_RESPONSE")
  })
  it("fails when the shutdown line is missing, after the SIGTERM line, or the SIGTERM line is missing", () => {
    expect(
      classifyR3({ ...base, stdoutLines: [READY_LINE, SIGTERM_LOG_LINE] }).code,
    ).toBe("R3_NO_SHUTDOWN_LOG")
    expect(
      classifyR3({
        ...base,
        stdoutLines: [READY_LINE, SIGTERM_LOG_LINE, SHUTDOWN_LINE],
      }).code,
    ).toBe("R3_LOG_ORDER")
    expect(
      classifyR3({ ...base, stdoutLines: [READY_LINE, SHUTDOWN_LINE] }).code,
    ).toBe("R3_NO_SIGTERM_LOG")
    expect(
      classifyR3({
        ...base,
        stdoutLines: [...lines, "[peephole] readiness: not ready (/p)"],
      }).code,
    ).toBe("R3_UNEXPECTED_READINESS_LOG")
  })
  it("fails on an unclean exit and on residue; is inconclusive on a request timeout, an exit timeout or unknown residue", () => {
    expect(classifyR3({ ...base, exit: { code: 1, signal: null } }).code).toBe(
      "R3_EXIT_NOT_CLEAN",
    )
    expect(
      classifyR3({ ...base, exit: { code: null, signal: "SIGKILL" } }).code,
    ).toBe("R3_EXIT_NOT_CLEAN")
    expect(
      classifyR3({ ...base, residue: { ...cleanResidue, containers: 1 } }).code,
    ).toBe("R3_RESIDUE")
    expect(
      classifyR3({ ...base, residue: { ...cleanResidue, newMounts: 2 } }).code,
    ).toBe("R3_RESIDUE")
    expect(
      classifyR3({ ...base, residue: { ...cleanResidue, links: null } }),
    ).toMatchObject({
      verdict: "INCONCLUSIVE",
      code: "R3_RESIDUE_UNKNOWN",
    })
    expect(
      classifyR3({ ...base, requests: [request(true, { kind: "timeout" })] })
        .verdict,
    ).toBe("INCONCLUSIVE")
    expect(classifyR3({ ...base, exit: null })).toMatchObject({
      verdict: "INCONCLUSIVE",
      code: "R3_EXIT_TIMEOUT",
    })
  })
  it("a FAIL outranks an INCONCLUSIVE condition", () => {
    expect(
      classifyR3({
        ...base,
        requests: [request(true, { kind: "timeout" }), request(true, ready)],
      }).verdict,
    ).toBe("FAIL")
  })
})

describe("runsc container count (shared contract with the combined harness)", () => {
  const ok = { exitCode: 0, timedOut: false }
  it("counts zero only for a successful command with a valid JSON [] or null", () => {
    expect(runscContainerCount({ ...ok, stdout: "[]\n" })).toBe(0)
    expect(runscContainerCount({ ...ok, stdout: "null\n" })).toBe(0)
    expect(runscContainerCount({ ...ok, stdout: " [ ] " })).toBe(0)
  })
  it("never treats empty output, whitespace or malformed JSON as zero", () => {
    // the defect: stdout || "null" turned an empty output into "no containers"
    for (const stdout of [
      "",
      " ",
      "\n",
      "[",
      "nul",
      "null null",
      "{",
      "undefined",
      "[]]",
    ])
      expect(runscContainerCount({ ...ok, stdout })).toBeNull()
  })
  it("never treats a failed or timed-out command as zero, even with a clean-looking output", () => {
    for (const bad of [
      { exitCode: 1, timedOut: false },
      { exitCode: null, timedOut: false },
      { exitCode: 0, timedOut: true },
    ]) {
      expect(runscContainerCount({ ...bad, stdout: "[]" })).toBeNull()
      expect(runscContainerCount({ ...bad, stdout: "null" })).toBeNull()
      expect(runscContainerCount({ ...bad, stdout: '[{"id":"a"}]' })).toBeNull()
    }
  })
  it("counts a non-empty array and rejects other shapes", () => {
    expect(
      runscContainerCount({ ...ok, stdout: '[{"id":"a"},{"id":"b"}]' }),
    ).toBe(2)
    for (const stdout of ["{}", '{"id":"a"}', "0", '"[]"', "true"])
      expect(runscContainerCount({ ...ok, stdout })).toBeNull()
  })
  it("a count of unknown makes the residue unknown, which is never PASS", () => {
    expect(
      classifyCleanup("R2", {
        stopVerified: true,
        exit: { code: 0, signal: null },
        residue: {
          ...cleanResidue,
          containers: runscContainerCount({ ...ok, stdout: "" }),
        },
      }),
    ).toEqual({ verdict: "INCONCLUSIVE", code: "R2_RESIDUE_UNKNOWN" })
  })
})

describe("cleanup (shared by R2 and R3)", () => {
  const input = {
    stopVerified: true,
    exit: { code: 0, signal: null } as const,
    residue: cleanResidue,
  }
  it("passes only for a verified stop, a clean exit and zero residue", () => {
    expect(classifyCleanup("R2", input)).toEqual({
      verdict: "PASS",
      code: "R2_CLEANUP_CLEAN",
    })
    expect(classifyCleanup("R3", input)).toEqual({
      verdict: "PASS",
      code: "R3_CLEANUP_CLEAN",
    })
  })
  it("an unproven identity or an exit timeout is INCONCLUSIVE", () => {
    expect(classifyCleanup("R2", { ...input, stopVerified: false })).toEqual({
      verdict: "INCONCLUSIVE",
      code: "R2_STOP_UNVERIFIED",
    })
    expect(classifyCleanup("R2", { ...input, exit: null })).toEqual({
      verdict: "INCONCLUSIVE",
      code: "R2_EXIT_TIMEOUT",
    })
  })
  it("an unverified stop outranks everything else (nothing was signalled, so nothing is known)", () => {
    expect(
      classifyCleanup("R2", {
        stopVerified: false,
        exit: { code: 9, signal: null },
        residue: { ...cleanResidue, containers: 3 },
      }).code,
    ).toBe("R2_STOP_UNVERIFIED")
  })
  it("an unclean exit or any residue is FAIL; unknown residue is INCONCLUSIVE", () => {
    for (const exit of [
      { code: 1, signal: null },
      { code: null, signal: "SIGKILL" as const },
      { code: 0, signal: "SIGTERM" as const },
    ])
      expect(classifyCleanup("R2", { ...input, exit })).toEqual({
        verdict: "FAIL",
        code: "R2_EXIT_NOT_CLEAN",
      })
    for (const key of Object.keys(cleanResidue) as Array<
      keyof typeof cleanResidue
    >) {
      expect(
        classifyCleanup("R2", {
          ...input,
          residue: { ...cleanResidue, [key]: 1 },
        }),
      ).toEqual({ verdict: "FAIL", code: "R2_RESIDUE" })
      expect(
        classifyCleanup("R2", {
          ...input,
          residue: { ...cleanResidue, [key]: null },
        }),
      ).toEqual({ verdict: "INCONCLUSIVE", code: "R2_RESIDUE_UNKNOWN" })
    }
  })
})

describe("R2 final verdict", () => {
  const passObservation = {
    verdict: "PASS",
    code: "R2_NOT_READY_DISK",
  } as const
  const cleanPass = { verdict: "PASS", code: "R2_CLEANUP_CLEAN" } as const
  it("is PASS only when the observation and the cleanup both pass", () => {
    expect(
      classifyR2Final({ observation: passObservation, cleanup: cleanPass }),
    ).toEqual(passObservation)
  })
  it("a failed cleanup downgrades an observed PASS to the cleanup result", () => {
    for (const cleanup of [
      { verdict: "FAIL", code: "R2_EXIT_NOT_CLEAN" },
      { verdict: "FAIL", code: "R2_RESIDUE" },
      { verdict: "INCONCLUSIVE", code: "R2_STOP_UNVERIFIED" },
      { verdict: "INCONCLUSIVE", code: "R2_RESIDUE_UNKNOWN" },
    ] as const)
      expect(
        classifyR2Final({ observation: passObservation, cleanup }),
      ).toEqual(cleanup)
  })
  it("never lets cleanup hide an observed readiness failure or an inconclusive observation", () => {
    for (const observation of [
      { verdict: "FAIL", code: "R2_NOT_503" },
      { verdict: "FAIL", code: "R2_WAS_READY" },
      { verdict: "INCONCLUSIVE", code: "DISK_FREE_SPACE_MOVED" },
    ] as const)
      for (const cleanup of [
        cleanPass,
        { verdict: "FAIL", code: "R2_RESIDUE" },
        { verdict: "INCONCLUSIVE", code: "R2_STOP_UNVERIFIED" },
      ] as const)
        expect(classifyR2Final({ observation, cleanup })).toEqual(observation)
  })
})

describe("R3 stop verification", () => {
  it("an unprovable stop is INCONCLUSIVE, but never hides an earlier readiness failure", () => {
    const lines = [READY_LINE, SHUTDOWN_LINE, SIGTERM_LOG_LINE]
    const good = {
      stdoutLines: lines,
      requests: [],
      stopVerified: false,
      exit: null,
      residue: cleanResidue,
    }
    expect(classifyR3(good)).toMatchObject({
      verdict: "INCONCLUSIVE",
      code: "R3_STOP_UNVERIFIED",
    })
    expect(
      classifyR3({
        ...good,
        requests: [{ afterShutdownLog: true, outcome: ready }],
      }),
    ).toMatchObject({ verdict: "FAIL", code: "R3_READY_AFTER_SHUTDOWN" })
  })
})

describe("probeEndpoint (loopback only)", () => {
  let server: Server | undefined
  afterEach(async () => {
    const closing = server
    server = undefined
    if (closing) {
      closing.closeAllConnections()
      await new Promise<void>((resolve) => closing.close(() => resolve()))
    }
  })
  const listen = (
    handler: Parameters<typeof createServer>[1],
  ): Promise<number> =>
    new Promise((resolve) => {
      server = createServer(handler)
      server.listen(0, "127.0.0.1", () =>
        resolve((server!.address() as AddressInfo).port),
      )
    })

  it("reports status and parsed JSON of a real answer", async () => {
    const port = await listen((_req, res) => {
      res.writeHead(503, { "content-type": "application/json" })
      res.end(JSON.stringify({ ready: false }))
    })
    expect(await probeEndpoint(port, "/readyz")).toEqual({
      kind: "http",
      status: 503,
      json: { ready: false },
    })
  })
  it("asks for a fresh connection every time", async () => {
    let seen: string | undefined
    const port = await listen((req, res) => {
      seen = req.headers.connection
      res.end("{}")
    })
    await probeEndpoint(port, "/healthz")
    expect(seen).toBe("close")
  })
  it("reports a refused connection as closed/refused, not as a response", async () => {
    const port = await listen((_req, res) => res.end("{}"))
    const closing = server!
    server = undefined
    await new Promise<void>((resolve) => closing.close(() => resolve()))
    expect(await probeEndpoint(port, "/readyz")).toEqual({
      kind: "closed",
      reason: "refused",
    })
  })
  it("reports a connection destroyed by the server as closed, never as a response", async () => {
    const port = await listen((req) => req.socket.destroy())
    const outcome = await probeEndpoint(port, "/readyz")
    expect(outcome.kind).toBe("closed")
  })
  it("reports a server that never answers as a timeout", async () => {
    const port = await listen(() => undefined)
    expect(await probeEndpoint(port, "/readyz", 150)).toEqual({
      kind: "timeout",
    })
  })
  it("an unparsable body is a response with json null", async () => {
    const port = await listen((_req, res) => res.end("not json"))
    expect(await probeEndpoint(port, "/readyz")).toEqual({
      kind: "http",
      status: 200,
      json: null,
    })
  })
})

describe("child PATH", () => {
  it("finds the first absolute PATH directory with an executable runsc", () => {
    const executable = (file: string) => file === "/opt/runsc/runsc"
    expect(findRunscDirectory("rel:/usr/bin:/opt/runsc:/bin", executable)).toBe(
      "/opt/runsc",
    )
    expect(findRunscDirectory("/usr/bin:/bin", executable)).toBeNull()
    expect(findRunscDirectory(undefined, executable)).toBeNull()
  })
  it("adds only a validated directory in front of the fixed system PATH", () => {
    expect(childPathWith(null)).toBe(
      "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    )
    expect(childPathWith("/opt/runsc")).toBe(
      "/opt/runsc:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    )
    expect(childPathWith("/usr/local/bin")).toBe(
      "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    )
    for (const bad of ["relative", "/a:/b", "/a b", "/a/../b"])
      expect(() => childPathWith(bad)).toThrow(
        "READINESS_RUNSC_DIRECTORY_INVALID",
      )
  })
})

describe("evidence", () => {
  const sourceSha = "a".repeat(40)
  const evidence = {
    schema: "peephole-b2-server-readiness/v1",
    scenario: "R3",
    verdict: "PASS",
    code: "R3_SHUTDOWN_CLEAN",
    sourceSha,
    detail: { requestsAfterLog: 2, httpDuringDrain: "NOT_OBSERVED" },
  } as const
  it("serializes only fixed identifiers and counters", () => {
    expect(formatReadinessEvidence(evidence, ["secret-value"])).toBe(
      `[b2-server-readiness-evidence] ${JSON.stringify(evidence)}`,
    )
  })
  it("carries the optional stage for R2's observation, cleanup and final lines", () => {
    const line = formatReadinessEvidence(
      { ...evidence, scenario: "R2", stage: "CLEANUP" },
      [],
    )
    expect(JSON.parse(line.slice(line.indexOf("{")))).toMatchObject({
      scenario: "R2",
      stage: "CLEANUP",
    })
  })
  it("refuses sensitive values, free-text codes, a bad sha and odd detail keys", () => {
    expect(() => formatReadinessEvidence(evidence, ["R3_SHUTDOWN"])).toThrow(
      "READINESS_EVIDENCE_CONTAINS_SENSITIVE_VALUE",
    )
    expect(() =>
      formatReadinessEvidence(
        { ...evidence, code: "disk is full at /var" },
        [],
      ),
    ).toThrow("READINESS_EVIDENCE_CODE_INVALID")
    expect(() =>
      formatReadinessEvidence({ ...evidence, sourceSha: "abc" }, []),
    ).toThrow("READINESS_EVIDENCE_SOURCE_SHA_INVALID")
    expect(() =>
      formatReadinessEvidence({ ...evidence, detail: { "/var/lib": 1 } }, []),
    ).toThrow("READINESS_EVIDENCE_DETAIL_KEY_INVALID")
  })
})
