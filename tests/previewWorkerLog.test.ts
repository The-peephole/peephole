import { describe, expect, it } from "vitest"

import {
  WORKER_LOG_SCHEMA,
  correlationIdFor,
  createWorkerJobLogger,
  type WorkerLogEvent,
} from "../services/preview-worker/workerLog"
import type { PreviewJobErrorCode } from "../types/preview"

const ALLOWED = new Set([
  "schema",
  "event",
  "correlationId",
  "queueWaitMs",
  "queueWaitKnown",
  "result",
  "phase",
  "outcome",
  "durationMs",
  "durationKnown",
  "errorCode",
])

function setup(times: number[] = [0]) {
  const events: WorkerLogEvent[] = []
  let index = 0
  const now = () => {
    const value = times[Math.min(index, times.length - 1)] ?? 0
    index += 1
    return value
  }
  const logger = createWorkerJobLogger("job-1", {
    sink: (event) => {
      events.push(event)
    },
    now,
  })
  return { events, logger }
}

describe("workerLog", () => {
  it("emits allowlisted keys only, one event per call", () => {
    const { events, logger } = setup([10])
    const returned = [
      logger.jobStarted(5),
      logger.cacheRecheck("miss"),
      logger.sandboxAllocated(0),
      logger.phaseFinished("build", "ok", 0),
      logger.jobCompleted(0),
      logger.jobFailed("BUILD_FAILED", 0),
      logger.cleanupFinished("ok", 0),
    ]
    expect(events).toHaveLength(7)
    expect(returned).toEqual(events)
    for (const event of events) {
      expect(event.schema).toBe(WORKER_LOG_SCHEMA)
      expect(event.correlationId).toBe("job-1")
      for (const key of Object.keys(event)) expect(ALLOWED.has(key)).toBe(true)
    }
    expect(events.map((e) => e.event)).toEqual([
      "job_started",
      "cache_recheck",
      "sandbox_allocated",
      "phase_finished",
      "job_completed",
      "job_failed",
      "cleanup_finished",
    ])
    expect(events[1]?.result).toBe("miss")
    expect(events[3]).toMatchObject({ phase: "build", outcome: "ok" })
    expect(events[5]?.errorCode).toBe("BUILD_FAILED")
  })

  it("applies the correlationId rule", () => {
    expect(correlationIdFor("abc_DEF-1")).toBe("abc_DEF-1")
    expect(correlationIdFor("a".repeat(64))).toBe("a".repeat(64))
    expect(correlationIdFor("a".repeat(65))).toBe("invalid-job-id")
    expect(correlationIdFor("-abc")).toBe("invalid-job-id")
    expect(correlationIdFor("bad id\n")).toBe("invalid-job-id")
    expect(correlationIdFor("")).toBe("invalid-job-id")
  })

  it("computes integer durations from a monotonic clock", () => {
    const { events, logger } = setup([112.6])
    logger.jobCompleted(100)
    expect(events[0]?.durationMs).toBe(13)
  })

  it("clamps a backwards clock to zero", () => {
    const { events, logger } = setup([50])
    logger.jobCompleted(100)
    expect(events[0]?.durationMs).toBe(0)
  })

  it("reports queue wait only when known", () => {
    const { events, logger } = setup()
    logger.jobStarted(12)
    logger.jobStarted()
    logger.jobStarted(-1)
    logger.jobStarted(Number.NaN)
    expect(events[0]).toMatchObject({ queueWaitMs: 12, queueWaitKnown: true })
    for (const event of events.slice(1)) {
      expect(event.queueWaitKnown).toBe(false)
      expect("queueWaitMs" in event).toBe(false)
    }
  })

  it("swallows a throwing sink", () => {
    const logger = createWorkerJobLogger("job-1", {
      sink: () => {
        throw new Error("boom")
      },
      now: () => 0,
    })
    expect(() => logger.jobCompleted(0)).not.toThrow()
    expect(logger.jobCompleted(0).event).toBe("job_completed")
  })

  it("swallows a rejecting sink without an unhandled rejection", async () => {
    const unhandled: unknown[] = []
    const record = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on("unhandledRejection", record)
    try {
      // A plain function, not vi.fn: a spy attaches its own handler to the
      // returned promise, which would hide exactly what this test looks for.
      let calls = 0
      const sink = () => {
        calls += 1
        return Promise.reject(new Error("boom"))
      }
      const logger = createWorkerJobLogger("job-1", {
        sink: sink as unknown as (event: WorkerLogEvent) => void,
        now: () => 0,
      })
      expect(() => logger.jobCompleted(0)).not.toThrow()
      // Node reports an unhandled rejection after the microtask queue drains,
      // so wait for a macrotask before looking.
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(calls).toBe(1)
      expect(unhandled).toEqual([])
    } finally {
      process.off("unhandledRejection", record)
    }
  })

  it("reads a rising clock once per duration", () => {
    const { events, logger } = setup([10, 25, 40.4])
    const startedAt = logger.now()
    logger.sandboxAllocated(startedAt)
    logger.jobCompleted(startedAt)
    expect(startedAt).toBe(10)
    expect(events.map((event) => event.durationMs)).toEqual([15, 30])
  })

  it("emits nothing without a sink", () => {
    const logger = createWorkerJobLogger("job-1")
    expect(logger.jobStarted().event).toBe("job_started")
    expect(typeof logger.now()).toBe("number")
  })

  it("logs an unknown error code as UNKNOWN", () => {
    const { events, logger } = setup()
    logger.jobFailed("NOPE" as PreviewJobErrorCode, 0)
    expect(events[0]?.errorCode).toBe("UNKNOWN")
  })

  it("never serialises secret-looking inputs", () => {
    const secret = "ghp_SECRET_TOKEN_value_123"
    const { events, logger } = (() => {
      const events: WorkerLogEvent[] = []
      const logger = createWorkerJobLogger(`${secret} with space`, {
        sink: (event) => {
          events.push(event)
        },
        now: () => 0,
      })
      return { events, logger }
    })()
    logger.jobStarted(1)
    logger.jobFailed({ toString: () => secret, secret } as never, 0)
    const text = JSON.stringify(events)
    expect(text).not.toContain("ghp_")
    expect(text).not.toContain("SECRET")
    expect(events[0]?.correlationId).toBe("invalid-job-id")
    expect(events[1]?.errorCode).toBe("UNKNOWN")
  })
})
