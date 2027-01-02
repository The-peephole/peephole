/**
 * Metrics observations for the real-server readiness harness (M2).
 *
 * Opt-in on top of tests/realServerReadiness.test.ts through
 * PEEPHOLE_B2_METRICS_MODE=off|on. The observations never change an R0-R3
 * verdict: they are recorded as their own evidence lines with fixed codes and
 * numeric/boolean details only (no body, header, path, address or log text).
 *
 * Pure parts (classification, /proc/net parsing, line formatting) are covered by
 * tests/metricsObservation.test.ts; the I/O helpers are exercised against the
 * real metrics listener there and on the real host by the harness.
 */
import { createHash } from "node:crypto"
import { request as httpRequest } from "node:http"
import net from "node:net"
import os from "node:os"

import { parseExposition } from "./prometheusTextParser"

export type MetricsMode = "off" | "on"
export type ObservationVerdict = "PASS" | "FAIL" | "INCONCLUSIVE"

export interface Observation {
  verdict: ObservationVerdict
  code: string
  detail?: Record<string, number | boolean>
  /** SHA-256 hex digests of response bodies (never the bodies). */
  digests?: Record<string, string>
}
const pass = (
  code: string,
  detail?: Record<string, number | boolean>,
): Observation => ({ verdict: "PASS", code, ...(detail ? { detail } : {}) })
const fail = (
  code: string,
  detail?: Record<string, number | boolean>,
): Observation => ({ verdict: "FAIL", code, ...(detail ? { detail } : {}) })
const inconclusive = (code: string): Observation => ({
  verdict: "INCONCLUSIVE",
  code,
})

export function readMetricsMode(env: NodeJS.ProcessEnv): MetricsMode | null {
  const value = env.PEEPHOLE_B2_METRICS_MODE
  return value === "off" || value === "on" ? value : null
}

const CODE = /^[A-Z0-9_]{1,64}$/
export const OBSERVATION_SCHEMA = "peephole-b2-metrics-observation/v1"

/** One evidence line: fixed fields only; anything else is rejected. */
export function formatObservation(input: {
  mode: MetricsMode
  check: string
  sourceSha: string
  observation: Observation
}): string {
  const { mode, check, sourceSha, observation } = input
  if (!CODE.test(check) || !CODE.test(observation.code))
    throw new Error("observation codes must be fixed enumerations")
  if (!/^[0-9a-f]{40}$/.test(sourceSha)) throw new Error("bad sha")
  const detail: Record<string, number | boolean> = {}
  for (const [key, value] of Object.entries(observation.detail ?? {})) {
    if (!/^[a-zA-Z0-9_]{1,40}$/.test(key)) throw new Error("bad detail key")
    if (typeof value !== "number" && typeof value !== "boolean")
      throw new Error("detail values are numbers or booleans")
    detail[key] = value
  }
  const digests: Record<string, string> = {}
  for (const [key, value] of Object.entries(observation.digests ?? {})) {
    if (!/^[a-zA-Z0-9]{1,40}$/.test(key)) throw new Error("bad digest key")
    if (!/^[0-9a-f]{64}$/.test(value))
      throw new Error("digests are sha-256 hex")
    digests[key] = value
  }
  return JSON.stringify({
    schema: OBSERVATION_SCHEMA,
    mode,
    check,
    verdict: observation.verdict,
    code: observation.code,
    sourceSha,
    ...(Object.keys(detail).length > 0 ? { detail } : {}),
    ...(Object.keys(digests).length > 0 ? { digests } : {}),
  })
}

// ------------------------------------------------------------- listeners

export interface Listener {
  family: 4 | 6
  /** Hex address as /proc/net prints it. */
  address: string
  port: number
}

/** LISTEN sockets (state 0A) from the text of /proc/net/tcp or /proc/net/tcp6. */
export function parseListeners(text: string, family: 4 | 6): Listener[] {
  const out: Listener[] = []
  for (const line of text.split("\n").slice(1)) {
    const fields = line.trim().split(/\s+/)
    const local = fields[1]
    if (fields[3] !== "0A" || local === undefined) continue
    const [address, port] = local.split(":")
    if (address === undefined || port === undefined) continue
    out.push({ family, address, port: parseInt(port, 16) })
  }
  return out
}

const V4_LOOPBACK = "0100007F" // 127.0.0.1 as /proc/net/tcp prints it (little endian)

export function classifyBinding(
  listeners: readonly Listener[],
  port: number,
): Observation {
  const mine = listeners.filter((l) => l.port === port)
  if (mine.length === 0) return fail("METRICS_NOT_LISTENING")
  const nonLoopback = mine.filter(
    (l) => !(l.family === 4 && l.address === V4_LOOPBACK),
  )
  if (nonLoopback.length > 0)
    return fail("METRICS_NON_LOOPBACK_BINDING", {
      listeners: mine.length,
      nonLoopback: nonLoopback.length,
    })
  if (mine.length !== 1)
    return fail("METRICS_BINDING_COUNT", { listeners: mine.length })
  return pass("METRICS_BOUND_LOOPBACK_V4_ONLY", { listeners: 1 })
}

export function classifyNoListener(
  listeners: readonly Listener[],
  port: number,
  code: string,
): Observation {
  const count = listeners.filter((l) => l.port === port).length
  return count === 0 ? pass(code) : fail(`${code}_LISTENER_PRESENT`, { count })
}

// ----------------------------------------------------- connection probes

export type ConnectOutcome = "connected" | "refused" | "other"

export function connectOutcome(
  host: string,
  port: number,
  timeoutMs = 2_000,
): Promise<ConnectOutcome> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port })
    const done = (outcome: ConnectOutcome) => {
      socket.destroy()
      resolve(outcome)
    }
    socket.setTimeout(timeoutMs, () => done("other"))
    socket.once("connect", () => done("connected"))
    socket.once("error", (error: NodeJS.ErrnoException) =>
      done(error.code === "ECONNREFUSED" ? "refused" : "other"),
    )
  })
}

export function classifyRefused(
  outcome: ConnectOutcome,
  code: string,
): Observation {
  if (outcome === "refused") return pass(code)
  return outcome === "connected"
    ? fail(`${code}_CONNECTED`)
    : inconclusive(`${code}_NOT_REFUSED_OTHER`)
}

/** Addresses of this host other than loopback, as connectable host strings. */
export function otherHostAddresses(): string[] {
  const out: string[] = []
  for (const [name, entries] of Object.entries(os.networkInterfaces()))
    for (const entry of entries ?? []) {
      if (entry.internal) continue
      out.push(
        entry.family === "IPv6" && entry.address.startsWith("fe80")
          ? `${entry.address}%${name}`
          : entry.address,
      )
    }
  return out
}

/** From this host only: it says nothing about an external machine. */
export function classifyOtherInterfaces(
  outcomes: readonly ConnectOutcome[],
): Observation {
  if (outcomes.length === 0) return inconclusive("NO_OTHER_HOST_ADDRESS")
  if (outcomes.includes("connected"))
    return fail("OTHER_ADDRESS_CONNECTED", { addresses: outcomes.length })
  if (outcomes.some((o) => o === "other"))
    return inconclusive("OTHER_ADDRESS_NOT_REFUSED")
  return pass("OTHER_ADDRESSES_REFUSED_FROM_HOST", {
    addresses: outcomes.length,
  })
}

// ------------------------------------------------------------ HTTP scrape

export interface RawResponse {
  status: number
  contentType: string | undefined
  body: string
}

export function rawGet(
  port: number,
  options: {
    path?: string
    host?: string
    method?: string
    authorization?: string
  } = {},
  timeoutMs = 3_000,
): Promise<RawResponse | null> {
  return new Promise((resolve) => {
    let settled = false
    const settle = (value: RawResponse | null) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: options.method ?? "GET",
        path: options.path ?? "/metrics",
        agent: false,
        headers: {
          connection: "close",
          ...(options.host !== undefined ? { host: options.host } : {}),
          ...(options.authorization !== undefined
            ? { authorization: options.authorization }
            : {}),
        },
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on("data", (chunk: Buffer) => chunks.push(chunk))
        response.on("end", () =>
          settle({
            status: response.statusCode ?? 0,
            contentType: response.headers["content-type"],
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        )
        response.on("error", () => settle(null))
      },
    )
    req.setTimeout(timeoutMs, () => {
      settle(null)
      req.destroy()
    })
    req.on("error", () => settle(null))
    req.end()
  })
}

export interface ExpositionFacts {
  families: number
  samples: number
  scrapes: number | null
  buildInfoVersion: string | null
  hasWorkerFamilies: boolean
}

const EXPOSITION_TYPE = "text/plain; version=0.0.4; charset=utf-8"
/**
 * M6 catalogue: 55 families (14 worker, 4 own, 4 HTTP/admission, 22 collector
 * and state, 10 host and maintenance, 1 end-to-end latency). Samples: counters and event-recorded
 * series are always present (488 with no collector value yet: 188 worker + 4
 * own + 198 HTTP and admission + 15 collector run counters + 29 host counters + 54 end-to-end);
 * gauges the collectors have not set (or that are stale) are omitted, never
 * zero, up to the 565 of the catalogue.
 */
// Resource Scheduling adds three families and 19 always-present samples (20 maximum).
const EXPECTED_FAMILIES = 58
const MIN_SAMPLES = 507
const MAX_SAMPLES = 585

/** Judges the text with the strict parser, never with the formatter's own view. */
export function inspectExposition(
  response: RawResponse | null,
  expected: { version: string; forbidden: readonly string[] },
): { observation: Observation; facts?: ExpositionFacts } {
  if (response === null)
    return { observation: inconclusive("SCRAPE_NO_RESPONSE") }
  if (response.status !== 200)
    return {
      observation: fail("SCRAPE_STATUS_NOT_200", { status: response.status }),
    }
  if (response.contentType !== EXPOSITION_TYPE)
    return { observation: fail("SCRAPE_CONTENT_TYPE") }
  if (
    expected.forbidden.some(
      (value) => value !== "" && response.body.includes(value),
    )
  )
    return { observation: fail("SCRAPE_CONTAINS_FORBIDDEN_VALUE") }
  let families
  try {
    families = parseExposition(response.body)
  } catch {
    return { observation: fail("SCRAPE_NOT_STRICT_EXPOSITION") }
  }
  const samples = families.reduce((n, f) => n + f.samples.length, 0)
  const scrapes =
    families.find((f) => f.name === "peephole_metrics_scrapes_total")
      ?.samples[0]?.value ?? null
  const buildInfoVersion =
    families.find((f) => f.name === "peephole_build_info")?.samples[0]?.labels
      .version ?? null
  const hasWorkerFamilies =
    families.filter(
      (f) =>
        f.name.startsWith("peephole_worker_") &&
        f.name !== "peephole_worker_loops",
    ).length === 14
  const facts: ExpositionFacts = {
    families: families.length,
    samples,
    scrapes,
    buildInfoVersion,
    hasWorkerFamilies,
  }
  const detail = { families: families.length, samples }
  if (
    families.length !== EXPECTED_FAMILIES ||
    samples < MIN_SAMPLES ||
    samples > MAX_SAMPLES
  )
    return { observation: fail("SCRAPE_SERIES_COUNT", detail), facts }
  if (!hasWorkerFamilies)
    return {
      observation: fail("SCRAPE_WORKER_FAMILIES_MISSING", detail),
      facts,
    }
  if (buildInfoVersion !== expected.version)
    return { observation: fail("SCRAPE_BUILD_INFO_VERSION", detail), facts }
  if (scrapes === null)
    return { observation: fail("SCRAPE_COUNTER_MISSING", detail), facts }
  return { observation: pass("SCRAPE_EXPOSITION_OK", detail), facts }
}

/** The scrape counter must rise by exactly one per successful scrape. */
export function classifyCounterProgress(
  values: ReadonlyArray<number | null>,
): Observation {
  if (values.length < 2 || values.some((v) => v === null))
    return inconclusive("COUNTER_UNKNOWN")
  const numbers = values as number[]
  for (let i = 1; i < numbers.length; i += 1)
    if ((numbers[i] as number) - (numbers[i - 1] as number) !== 1)
      return fail("COUNTER_NOT_ONE_PER_SCRAPE", { scrapes: numbers.length })
  return pass("COUNTER_ONE_PER_SCRAPE", { scrapes: numbers.length })
}

export function classifyStatus(
  response: RawResponse | null,
  expectedStatus: number,
  code: string,
): Observation {
  if (response === null) return inconclusive(`${code}_NO_RESPONSE`)
  return response.status === expectedStatus
    ? pass(code, { status: response.status })
    : fail(`${code}_WRONG_STATUS`, { status: response.status })
}

/** Log lines about metrics: fixed codes only (the harness passes the child's stdout). */
export function metricsLogLines(lines: readonly string[]): string[] {
  return lines.filter((line) => line.startsWith("[peephole] metrics"))
}

/**
 * The API port must never serve the exposition. Judged on content, not on "not
 * 200": the real API answers an unauthenticated request to any non-public path
 * with 401 (authentication runs before routing), so /metrics must be answered
 * exactly as an unregistered path is (same status, content type and body), as
 * JSON, and must not look like an exposition. See
 * tests/apiPortMetricsExposure.test.ts, which pins the real router and
 * authentication order in portable tests.
 */
export function classifyApiPortNoExposition(
  metrics: RawResponse | null,
  unregistered: RawResponse | null,
): Observation {
  if (metrics === null || unregistered === null)
    return inconclusive("API_PORT_NO_RESPONSE")
  if (
    /^# (HELP|TYPE) /m.test(metrics.body) ||
    metrics.body.includes("peephole_") ||
    /text\/plain/i.test(metrics.contentType ?? "")
  )
    return fail("API_PORT_SERVES_EXPOSITION", { status: metrics.status })
  if (!/application\/json/i.test(metrics.contentType ?? ""))
    return fail("API_PORT_NOT_JSON", { status: metrics.status })
  if (
    metrics.status !== unregistered.status ||
    metrics.contentType !== unregistered.contentType ||
    metrics.body !== unregistered.body
  )
    return fail("API_PORT_METRICS_DIFFERS_FROM_UNREGISTERED", {
      status: metrics.status,
      otherStatus: unregistered.status,
    })
  return [401, 404].includes(metrics.status)
    ? pass("API_PORT_NO_EXPOSITION_SAME_AS_UNREGISTERED", {
        status: metrics.status,
        identicalBody: true,
      })
    : fail("API_PORT_UNEXPECTED_STATUS", { status: metrics.status })
}

/**
 * The API port's answer to /metrics against its answer to an unregistered path,
 * for one authentication condition, with status, content-type class and body
 * digests as evidence (the first real run kept no body). Judged by
 * classifyApiPortNoExposition; the digests are recorded, equality is required.
 */
export function apiPortEvidence(
  metrics: RawResponse | null,
  unregistered: RawResponse | null,
): Observation {
  const verdict = classifyApiPortNoExposition(metrics, unregistered)
  if (metrics === null || unregistered === null) return verdict
  const sha = (text: string): string =>
    createHash("sha256").update(text).digest("hex")
  return {
    ...verdict,
    detail: {
      ...(verdict.detail ?? {}),
      status: metrics.status,
      otherStatus: unregistered.status,
      jsonContentType: /application\/json/i.test(metrics.contentType ?? ""),
      bodyBytes: Buffer.byteLength(metrics.body),
    },
    digests: {
      metricsBody: sha(metrics.body),
      unregisteredBody: sha(unregistered.body),
    },
  }
}
