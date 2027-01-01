import { createHash } from "node:crypto"
import net from "node:net"
import { afterEach, describe, expect, it } from "vitest"

import { composeMetricsRuntime } from "../services/observability/metricsRuntime"
import { createWorkerMetrics } from "../services/preview-worker/workerMetrics"
import {
  apiPortEvidence,
  classifyApiPortNoExposition,
  classifyBinding,
  classifyCounterProgress,
  classifyNoListener,
  classifyOtherInterfaces,
  classifyRefused,
  classifyStatus,
  connectOutcome,
  formatObservation,
  inspectExposition,
  metricsLogLines,
  parseListeners,
  rawGet,
  readMetricsMode,
} from "./support/metricsObservation"
import { freeLoopbackPort } from "./support/serverCrashHarness"

const HEADER =
  "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmit   uid  timeout inode\n"
const row = (local: string, state: string) =>
  `   0: ${local} 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000     0        0 1 1 0000000000000000 100 0 0 10 0\n`
const SHA = "a".repeat(40)

describe("/proc/net parsing and binding classification", () => {
  it("reads only LISTEN rows", () => {
    const text =
      HEADER + row("0100007F:2382", "0A") + row("0100007F:2383", "01")
    expect(parseListeners(text, 4)).toEqual([
      { family: 4, address: "0100007F", port: 0x2382 },
    ])
  })
  it("passes only for exactly one 127.0.0.1 IPv4 listener", () => {
    const v4 = parseListeners(HEADER + row("0100007F:2382", "0A"), 4)
    expect(classifyBinding(v4, 0x2382).verdict).toBe("PASS")
    expect(classifyBinding([], 0x2382).code).toBe("METRICS_NOT_LISTENING")
    const wild = parseListeners(HEADER + row("00000000:2382", "0A"), 4)
    expect(classifyBinding(wild, 0x2382).code).toBe(
      "METRICS_NON_LOOPBACK_BINDING",
    )
    const six = parseListeners(
      HEADER + row("00000000000000000000000001000000:2382", "0A"),
      6,
    )
    expect(classifyBinding([...v4, ...six], 0x2382).verdict).toBe("FAIL")
    expect(classifyBinding([...v4, ...v4], 0x2382).code).toBe(
      "METRICS_BINDING_COUNT",
    )
    expect(classifyBinding(wild, 9999).code).toBe("METRICS_NOT_LISTENING")
  })
  it("a reclaimed port has no listener", () => {
    const v4 = parseListeners(HEADER + row("0100007F:2382", "0A"), 4)
    expect(classifyNoListener(v4, 0x2382, "X").verdict).toBe("FAIL")
    expect(classifyNoListener(v4, 1234, "X").verdict).toBe("PASS")
  })
})

describe("classifiers", () => {
  it("counter progress is exactly one per scrape and unknown is not a pass", () => {
    expect(classifyCounterProgress([1, 2, 3, 4]).verdict).toBe("PASS")
    expect(classifyCounterProgress([1, 2, 4]).verdict).toBe("FAIL")
    expect(classifyCounterProgress([1, 1]).verdict).toBe("FAIL")
    expect(classifyCounterProgress([1, null]).verdict).toBe("INCONCLUSIVE")
    expect(classifyCounterProgress([1]).verdict).toBe("INCONCLUSIVE")
  })
  it("other interfaces: connected fails, none found or odd errors are inconclusive", () => {
    expect(classifyOtherInterfaces(["refused", "refused"]).verdict).toBe("PASS")
    expect(classifyOtherInterfaces(["refused", "connected"]).verdict).toBe(
      "FAIL",
    )
    expect(classifyOtherInterfaces(["refused", "other"]).verdict).toBe(
      "INCONCLUSIVE",
    )
    expect(classifyOtherInterfaces([]).code).toBe("NO_OTHER_HOST_ADDRESS")
  })
  it("refused and status classification", () => {
    expect(classifyRefused("refused", "C").verdict).toBe("PASS")
    expect(classifyRefused("connected", "C").verdict).toBe("FAIL")
    expect(classifyRefused("other", "C").verdict).toBe("INCONCLUSIVE")
    expect(classifyStatus(null, 421, "C").verdict).toBe("INCONCLUSIVE")
    expect(
      classifyStatus(
        { status: 421, contentType: undefined, body: "" },
        421,
        "C",
      ).verdict,
    ).toBe("PASS")
    expect(
      classifyStatus(
        { status: 200, contentType: undefined, body: "" },
        421,
        "C",
      ).verdict,
    ).toBe("FAIL")
  })
  it("mode and log filter", () => {
    expect(readMetricsMode({ PEEPHOLE_B2_METRICS_MODE: "on" })).toBe("on")
    expect(readMetricsMode({ PEEPHOLE_B2_METRICS_MODE: "off" })).toBe("off")
    expect(readMetricsMode({ PEEPHOLE_B2_METRICS_MODE: "1" })).toBeNull()
    expect(readMetricsMode({})).toBeNull()
    expect(
      metricsLogLines([
        "[peephole] metrics disabled (reason=X)",
        "[peephole] ready",
      ]),
    ).toHaveLength(1)
  })
})

describe("evidence line format", () => {
  it("emits fixed fields and refuses free text", () => {
    const line = formatObservation({
      mode: "on",
      check: "ON_BINDING",
      sourceSha: SHA,
      observation: {
        verdict: "PASS",
        code: "OK",
        detail: { listeners: 1, flag: true },
      },
    })
    expect(JSON.parse(line)).toMatchObject({
      schema: "peephole-b2-metrics-observation/v1",
      mode: "on",
      detail: { listeners: 1, flag: true },
    })
    const base = { mode: "on" as const, check: "C", sourceSha: SHA }
    expect(() =>
      formatObservation({
        ...base,
        observation: { verdict: "PASS", code: "free text" },
      }),
    ).toThrow()
    expect(() =>
      formatObservation({
        ...base,
        observation: {
          verdict: "PASS",
          code: "OK",
          detail: { a: "x" as unknown as number },
        },
      }),
    ).toThrow()
    expect(() =>
      formatObservation({
        ...base,
        sourceSha: "short",
        observation: { verdict: "PASS", code: "OK" },
      }),
    ).toThrow()
  })
})

describe("against the real metrics listener", () => {
  const stops: Array<() => Promise<void>> = []
  afterEach(async () => {
    await Promise.all(stops.splice(0).map((stop) => stop()))
  })
  async function run(version = "0.3.1") {
    const port = await freeLoopbackPort()
    const runtime = composeMetricsRuntime({
      env: {
        PEEPHOLE_METRICS: "1",
        PEEPHOLE_METRICS_PORT: String(port),
      } as NodeJS.ProcessEnv,
      otherPorts: [],
      workerMetrics: createWorkerMetrics(),
      version: () => version,
      log: () => undefined,
    })
    stops.push(() => runtime.stop())
    await runtime.start()
    return port
  }
  it("the exposition inspection accepts the real output and counts one per scrape", async () => {
    const port = await run()
    const values: Array<number | null> = []
    for (let i = 0; i < 3; i += 1) {
      const inspected = inspectExposition(await rawGet(port), {
        version: "0.3.1",
        forbidden: [],
      })
      expect(inspected.observation).toMatchObject({
        verdict: "PASS",
        detail: { families: 55, samples: 488 },
      })
      values.push(inspected.facts?.scrapes ?? null)
    }
    expect(classifyCounterProgress(values).verdict).toBe("PASS")
  })
  it("rejects a wrong version, a forbidden value, a wrong status and no response", async () => {
    const port = await run()
    const response = await rawGet(port)
    expect(
      inspectExposition(response, { version: "9.9.9", forbidden: [] })
        .observation.code,
    ).toBe("SCRAPE_BUILD_INFO_VERSION")
    expect(
      inspectExposition(response, {
        version: "0.3.1",
        forbidden: ["peephole_build_info"],
      }).observation.code,
    ).toBe("SCRAPE_CONTAINS_FORBIDDEN_VALUE")
    expect(
      inspectExposition(await rawGet(port, { host: "example.invalid" }), {
        version: "0.3.1",
        forbidden: [],
      }).observation.code,
    ).toBe("SCRAPE_STATUS_NOT_200")
    expect(
      inspectExposition(null, { version: "0.3.1", forbidden: [] }).observation
        .verdict,
    ).toBe("INCONCLUSIVE")
    expect(
      inspectExposition(response && { ...response, body: "garbage" }, {
        version: "0.3.1",
        forbidden: [],
      }).observation.code,
    ).toBe("SCRAPE_NOT_STRICT_EXPOSITION")
  })
  it("host and method checks the harness relies on", async () => {
    const port = await run()
    expect((await rawGet(port, { host: "example.invalid" }))?.status).toBe(421)
    expect(
      (await rawGet(port, { host: `localhost:${String(port)}` }))?.status,
    ).toBe(200)
    expect((await rawGet(port, { method: "POST" }))?.status).toBe(405)
    expect((await rawGet(port, { path: "/other" }))?.status).toBe(404)
  })
  it("connect outcomes: connected while listening, refused after stop", async () => {
    const port = await run()
    expect(await connectOutcome("127.0.0.1", port)).toBe("connected")
    const holder = net.createServer()
    await new Promise<void>((resolve) => holder.listen(0, "127.0.0.1", resolve))
    const free = (holder.address() as net.AddressInfo).port
    await new Promise<void>((resolve) => holder.close(() => resolve()))
    expect(await connectOutcome("127.0.0.1", free)).toBe("refused")
  })
})

describe("API port: no exposition, judged on content", () => {
  const json = "application/json; charset=utf-8"
  const unauth = {
    status: 401,
    contentType: json,
    body: '{"error":{"code":"UNAUTHORIZED","message":"x"}}',
  }
  it("passes when /metrics is answered exactly as an unregistered path (401 or 404, JSON)", () => {
    expect(classifyApiPortNoExposition(unauth, { ...unauth }).verdict).toBe(
      "PASS",
    )
    const notFound = {
      status: 404,
      contentType: json,
      body: '{"error":{"code":"NOT_FOUND"}}',
    }
    expect(classifyApiPortNoExposition(notFound, { ...notFound }).verdict).toBe(
      "PASS",
    )
  })
  it("fails on an exposition even though it is a 200, or one that is not a 200", () => {
    const exposition = {
      status: 200,
      contentType: "text/plain; version=0.0.4; charset=utf-8",
      body: "# TYPE peephole_x counter\npeephole_x 1\n",
    }
    expect(classifyApiPortNoExposition(exposition, unauth).code).toBe(
      "API_PORT_SERVES_EXPOSITION",
    )
    expect(
      classifyApiPortNoExposition({ ...exposition, status: 500 }, unauth)
        .verdict,
    ).toBe("FAIL")
    expect(
      classifyApiPortNoExposition(
        { ...unauth, body: "peephole_metrics_scrapes_total 1" },
        unauth,
      ).verdict,
    ).toBe("FAIL")
  })
  it("fails when /metrics differs from an unregistered path, is not JSON, has an odd status, or nothing came back", () => {
    expect(
      classifyApiPortNoExposition({ ...unauth, status: 404 }, unauth).code,
    ).toBe("API_PORT_METRICS_DIFFERS_FROM_UNREGISTERED")
    expect(
      classifyApiPortNoExposition({ ...unauth, body: "{}" }, unauth).code,
    ).toBe("API_PORT_METRICS_DIFFERS_FROM_UNREGISTERED")
    expect(
      classifyApiPortNoExposition(
        { ...unauth, contentType: "text/html" },
        { ...unauth, contentType: "text/html" },
      ).code,
    ).toBe("API_PORT_NOT_JSON")
    const odd = { ...unauth, status: 418 }
    expect(classifyApiPortNoExposition(odd, odd).code).toBe(
      "API_PORT_UNEXPECTED_STATUS",
    )
    expect(classifyApiPortNoExposition(null, unauth).verdict).toBe(
      "INCONCLUSIVE",
    )
  })
})

describe("API port evidence with digests", () => {
  const json = "application/json; charset=utf-8"
  const body = '{"error":{"code":"UNAUTHORIZED"}}'
  const sha = (text: string) => createHash("sha256").update(text).digest("hex")
  it("records status, content-type class and sha-256 digests of both bodies, never the bodies", () => {
    const response = { status: 401, contentType: json, body }
    const observation = apiPortEvidence(response, { ...response })
    expect(observation.verdict).toBe("PASS")
    expect(observation.detail).toMatchObject({
      status: 401,
      otherStatus: 401,
      jsonContentType: true,
    })
    expect(observation.digests).toEqual({
      metricsBody: sha(body),
      unregisteredBody: sha(body),
    })
    const line = formatObservation({
      mode: "on",
      check: "ON_API_PORT_UNAUTHENTICATED",
      sourceSha: "a".repeat(40),
      observation,
    })
    expect(line).toContain(sha(body))
    expect(line).not.toContain("UNAUTHORIZED")
  })
  it("a different body is a failure whose digests differ", () => {
    const a = { status: 401, contentType: json, body }
    const b = { status: 401, contentType: json, body: '{"other":1}' }
    const observation = apiPortEvidence(a, b)
    expect(observation.verdict).toBe("FAIL")
    expect(observation.digests?.metricsBody).not.toBe(
      observation.digests?.unregisteredBody,
    )
  })
  it("refuses a digest that is not a sha-256", () => {
    expect(() =>
      formatObservation({
        mode: "on",
        check: "C",
        sourceSha: "a".repeat(40),
        observation: {
          verdict: "PASS",
          code: "OK",
          digests: { x: "not-a-digest" },
        },
      }),
    ).toThrow()
  })
  it("nothing back is inconclusive", () => {
    expect(
      apiPortEvidence(null, { status: 401, contentType: json, body }).verdict,
    ).toBe("INCONCLUSIVE")
  })
})
