import { describe, expect, it } from "vitest"

import {
  METRICS_BIND_HOST,
  readMetricsConfig,
} from "../services/observability/metricsConfig"

const others = [8787, 8788, 8790]
const read = (env: Record<string, string | undefined>) =>
  readMetricsConfig(env as NodeJS.ProcessEnv, others)

describe("metrics configuration", () => {
  it("is off by default", () => {
    expect(read({})).toEqual({ enabled: false })
    expect(read({ PEEPHOLE_METRICS_PORT: "9100" })).toEqual({ enabled: false })
  })
  it.each(["", "0"])(
    "is off, without a complaint, for PEEPHOLE_METRICS=%j",
    (flag) => {
      expect(
        read({ PEEPHOLE_METRICS: flag, PEEPHOLE_METRICS_PORT: "9100" }),
      ).toEqual({
        enabled: false,
      })
    },
  )
  it.each([
    "true",
    "yes",
    "on",
    "TRUE",
    " 1",
    "1 ",
    "01",
    "2",
    "enabled",
    "1\n",
  ])(
    "is off, and says why, for PEEPHOLE_METRICS=%j (only the exact value 1 turns it on)",
    (flag) => {
      expect(
        read({ PEEPHOLE_METRICS: flag, PEEPHOLE_METRICS_PORT: "9100" }),
      ).toEqual({
        enabled: false,
        problem: "FLAG_INVALID",
      })
    },
  )
  it("is on with the exact flag and a valid port, always on 127.0.0.1", () => {
    expect(
      read({ PEEPHOLE_METRICS: "1", PEEPHOLE_METRICS_PORT: "9100" }),
    ).toEqual({
      enabled: true,
      host: "127.0.0.1",
      port: 9100,
    })
    expect(METRICS_BIND_HOST).toBe("127.0.0.1")
  })
  it("accepts the whole unprivileged range and nothing outside it", () => {
    for (const port of ["1024", "9100", "65535"])
      expect(
        read({ PEEPHOLE_METRICS: "1", PEEPHOLE_METRICS_PORT: port }).enabled,
      ).toBe(true)
    for (const port of [
      "0",
      "80",
      "443",
      "1023",
      "65536",
      "99999",
      "100000",
      "-1",
      "1e4",
      "9100.5",
      " 9100",
      "9100 ",
      "0x2390",
      "9_100",
      "abc",
      "٩١٠٠",
      "+9100",
    ])
      expect(
        read({ PEEPHOLE_METRICS: "1", PEEPHOLE_METRICS_PORT: port }),
      ).toEqual({
        enabled: false,
        problem: "PORT_INVALID",
      })
  })
  it("reports a missing port", () => {
    expect(read({ PEEPHOLE_METRICS: "1" })).toEqual({
      enabled: false,
      problem: "PORT_MISSING",
    })
    expect(read({ PEEPHOLE_METRICS: "1", PEEPHOLE_METRICS_PORT: "" })).toEqual({
      enabled: false,
      problem: "PORT_MISSING",
    })
  })
  it("refuses the port of every other listener of the product", () => {
    for (const port of others)
      expect(
        read({ PEEPHOLE_METRICS: "1", PEEPHOLE_METRICS_PORT: String(port) }),
      ).toEqual({
        enabled: false,
        problem: "PORT_CONFLICT",
      })
  })
  it("has no way to choose another host: no variable is read for it", () => {
    for (const host of [
      "0.0.0.0",
      "::",
      "::1",
      "localhost",
      "192.168.1.5",
      "10.0.0.1",
      "",
    ]) {
      const config = read({
        PEEPHOLE_METRICS: "1",
        PEEPHOLE_METRICS_PORT: "9100",
        PEEPHOLE_METRICS_HOST: host,
        PEEPHOLE_METRICS_BIND: host,
        PEEPHOLE_API_HOST: host,
        HOST: host,
      })
      expect(config).toEqual({ enabled: true, host: "127.0.0.1", port: 9100 })
    }
  })
  it("never throws and never echoes the offending value", () => {
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error("boom")
        },
      },
    ) as NodeJS.ProcessEnv
    expect(() => readMetricsConfig(hostile, others)).not.toThrow()
    expect(readMetricsConfig(hostile, others).enabled).toBe(false)
    const secret = "ghp_0123456789abcdef0123456789abcdef0123"
    const result = read({
      PEEPHOLE_METRICS: "1",
      PEEPHOLE_METRICS_PORT: secret,
    })
    expect(JSON.stringify(result)).not.toContain(secret)
    expect(JSON.stringify(read({ PEEPHOLE_METRICS: secret }))).not.toContain(
      secret,
    )
  })
})
