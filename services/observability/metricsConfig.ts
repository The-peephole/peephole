/**
 * Metrics listener configuration (M2, docs/METRICS_DESIGN.md section 4).
 *
 * - Off by default: only the exact value `1` of `PEEPHOLE_METRICS` turns it on.
 * - The host is a constant (`127.0.0.1`). No environment variable, option or
 *   argument can change it; `PEEPHOLE_METRICS_HOST` is not read anywhere.
 * - A bad configuration never throws and never stops the product: the result
 *   is "disabled" with a fixed problem code (never the offending value), the
 *   caller logs one fixed line and goes on without metrics.
 */

export const METRICS_BIND_HOST = "127.0.0.1" as const

export type MetricsConfigProblem =
  "FLAG_INVALID" | "PORT_MISSING" | "PORT_INVALID" | "PORT_CONFLICT"

export type MetricsConfig =
  | { readonly enabled: false; readonly problem?: MetricsConfigProblem }
  | {
      readonly enabled: true
      readonly host: typeof METRICS_BIND_HOST
      readonly port: number
    }

/**
 * @param otherPorts ports of the product's other listeners (API, artifact
 *   host, TLS ask); the metrics port must differ from every one of them.
 */
export function readMetricsConfig(
  environment: NodeJS.ProcessEnv,
  otherPorts: readonly number[],
): MetricsConfig {
  try {
    const flag = environment.PEEPHOLE_METRICS
    if (flag === undefined || flag === "" || flag === "0")
      return { enabled: false }
    // "true", "yes", " 1": not enabled, and the operator is told why
    if (flag !== "1") return { enabled: false, problem: "FLAG_INVALID" }

    const raw = environment.PEEPHOLE_METRICS_PORT
    if (raw === undefined || raw === "")
      return { enabled: false, problem: "PORT_MISSING" }
    if (!/^[1-9][0-9]{3,4}$/.test(raw))
      return { enabled: false, problem: "PORT_INVALID" }
    const port = Number(raw)
    if (port < 1024 || port > 65_535)
      return { enabled: false, problem: "PORT_INVALID" }
    if (otherPorts.includes(port))
      return { enabled: false, problem: "PORT_CONFLICT" }
    return { enabled: true, host: METRICS_BIND_HOST, port }
  } catch {
    return { enabled: false, problem: "PORT_INVALID" }
  }
}
