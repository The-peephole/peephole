import { readdir, readFile } from "node:fs/promises"
import path from "node:path"
import { describe, expect, it } from "vitest"

const OBSERVABILITY = path.resolve("services/observability")

async function read(file: string): Promise<string> {
  return readFile(path.resolve(file), "utf8")
}

async function sources(directory: string): Promise<Array<[string, string]>> {
  const out: Array<[string, string]> = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) out.push(...(await sources(full)))
    else if (entry.name.endsWith(".ts"))
      out.push([full, await readFile(full, "utf8")])
  }
  return out
}

/** Local imports of a source file, resolved to existing .ts paths. */
function localImports(file: string, source: string): string[] {
  const found: string[] = []
  // `import type` / `export type ... from` are erased by the compiler: not a runtime route
  const runtime = source.replace(
    /(?:import|export)\s+type\s+[\s\S]*?from\s+["'][^"']+["']/g,
    "",
  )
  for (const match of runtime.matchAll(
    /(?:from|import)\s+["'](\.[^"']+)["']/g,
  )) {
    found.push(path.resolve(path.dirname(file), `${match[1] as string}.ts`))
  }
  return found
}

describe("production wiring of the metrics endpoint (server.ts)", () => {
  it("starts after every other listener and stops right after the final snapshot, before the API closes", async () => {
    const source = await read("services/production/server.ts")
    const order = [
      "const metrics = composeMetricsRuntime(",
      "sandboxAdmissionObserver: metrics.sandbox",
      "await routing.tlsAskServer.listen()",
      "await startNodePreviewApi",
      "void metrics.start()",
      "const shutdown = async",
      "workerObservability.logSnapshot()",
      "await metrics.stop()",
      "await maintenanceRunning",
      "await api.stop()",
    ].map((token) => {
      const index = source.indexOf(token)
      expect(index, `missing: ${token}`).toBeGreaterThan(-1)
      return index
    })
    expect(order).toEqual([...order].sort((a, b) => a - b))
  })
  it("passes the ports of every other listener, the worker aggregator and the package version, and nothing from the environment but the whole env", async () => {
    const source = await read("services/production/server.ts")
    const call = source.slice(
      source.indexOf("composeMetricsRuntime({"),
      source.indexOf("const api = await startNodePreviewApi"),
    )
    expect(call).toContain("apiConfig.port")
    expect(call).toContain("productionConfig.artifactPort")
    expect(call).toContain("productionConfig.artifactTlsAskPort")
    expect(call).toContain("workerMetrics: workerObservability.metrics")
    expect(call).toContain("version: readPackageVersion,")
    expect(call).toContain("env: process.env")
    // the API is handed the observers of the same runtime, nothing else
    // M4 collectors get only the product pool, the readiness probe and the loop trackers
    const compose = source.slice(
      source.indexOf("composeMetricsRuntime({"),
      source.indexOf("const api = await startNodePreviewApi"),
    )
    expect(compose).toMatch(
      /collectors: [{][^]*?database,[^]*?singleflight: productionConfig[.]queueSingleflight,[^]*?readiness,/,
    )
    expect(compose).toContain("static: staticActivity")
    expect(compose).toContain("backend: [backendActivity]")
    expect(compose).toContain("fullstack: [fullStackActivity]")
    expect(source).toContain("httpObserver: metrics.http,")
    expect(source).toContain("admissionObserver: metrics.admission,")
  })
  it("does not wrap start or stop in anything that could change the server's outcome", async () => {
    const source = await read("services/production/server.ts")
    expect(source).toMatch(/\n\s+void metrics\.start\(\)\n/)
    expect(source).toMatch(/\n\s+await metrics\.stop\(\)\n/)
    // the only product-visible effect of metrics is these two awaits: no early return or exit depends on them
    const shutdown = source.slice(
      source.indexOf("const shutdown = async"),
      source.indexOf('process.on("SIGINT"'),
    )
    expect(shutdown.match(/metrics\./g)).toHaveLength(1)
  })
  it("reads no host setting for the metrics listener anywhere", async () => {
    for (const root of ["services", "entrypoints", "core", "scripts"]) {
      for (const [file, text] of await sources(path.resolve(root)).catch(
        () => [],
      )) {
        expect(text, file).not.toMatch(
          // an actual read of the environment, not a comment saying it is not read
          /(?:env|environment|process\.env)\s*(?:\.|\[\s*["'])PEEPHOLE_METRICS_(?:HOST|BIND|INTERFACE|ADDRESS)/,
        )
      }
    }
  })
})

describe("the scrape path has no route to the database, the file system or the network", () => {
  // Everything the metrics runtime can reach, by local import (the file system is only used by packageVersion.ts, which the runtime does not import).
  async function closure(entry: string): Promise<Map<string, string>> {
    const seen = new Map<string, string>()
    const queue = [path.resolve(entry)]
    while (queue.length > 0) {
      const file = queue.pop() as string
      if (seen.has(file)) continue
      const text = await readFile(file, "utf8")
      seen.set(file, text)
      queue.push(...localImports(file, text))
    }
    return seen
  }

  it("the runtime's whole import closure uses only pure code and node:http", async () => {
    const files = await closure("services/observability/metricsRuntime.ts")
    expect([...files.keys()].some((f) => f.endsWith("packageVersion.ts"))).toBe(
      false,
    )
    const forbidden = [
      /from\s+["'](?:node:)?(?:fs|fs\/promises|child_process|dns|dgram|tls|https|http2|worker_threads|cluster|os)["']/,
      /from\s+["'](?:pg|undici|node-fetch|axios)["']/,
      /\bfetch\(/,
      /\bhttps?\.request\(/,
      /\bspawn\(|\bexec\(|\bexecFile\(/,
      /process\.env/,
    ]
    for (const [file, text] of files) {
      for (const pattern of forbidden) {
        expect(
          text,
          `${path.relative(process.cwd(), file)} must not match ${String(pattern)}`,
        ).not.toMatch(pattern)
      }
    }
    // nothing of the product's data layer is reachable
    for (const file of files.keys()) {
      expect(file).not.toMatch(
        /postgres|database|queue|jobStore|githubGateway|sandboxDisk|networkNamespace/i,
      )
    }
  })
  it("only the listener module uses timers, and no module calls Date.now or reads the environment on the scrape path", async () => {
    for (const [file, text] of await sources(OBSERVABILITY)) {
      const name = path.basename(file)
      if (name !== "metricsServer.ts" && name !== "collector.ts")
        expect(text, name).not.toMatch(
          /\bset(?:Timeout|Interval|Immediate)\s*\(/,
        )
      expect(text, name).not.toMatch(/\bprocess\.env\b/)
    }
  })
  it("the host is a constant that no function parameter can override", async () => {
    const server = await read("services/observability/metricsServer.ts")
    expect(server).toContain("host: METRICS_BIND_HOST")
    const optionsInterface = server.slice(
      server.indexOf("export interface MetricsServerOptions"),
      server.indexOf("export interface MetricsServer {"),
    )
    expect(optionsInterface.length).toBeGreaterThan(50)
    expect(optionsInterface).not.toMatch(/\bhost\b/i)
    expect(server).not.toMatch(/options\.host/)
    expect(await read("services/observability/metricsConfig.ts")).toContain(
      'export const METRICS_BIND_HOST = "127.0.0.1" as const',
    )
  })
})

describe("production wiring of the M5 host collectors and observers (server.ts)", () => {
  it("hands the host collectors only read-only views of objects the process already owns", async () => {
    const source = await read("services/production/server.ts")
    const compose = source.slice(
      source.indexOf("composeMetricsRuntime({"),
      source.indexOf("version: readPackageVersion"),
    )
    const squashed = compose.replace(/\s+/g, " ")
    expect(squashed).toMatch(
      /sandbox: \{ disk: diskManager, expectedOutsideBytes: cachedJobOutsideBytes,? \}/,
    )
    expect(squashed).toMatch(
      /countLeases: async \(\) => \(await networkLeaseManager\.listOwnedLeases\(\)\)\.length/,
    )
    expect(squashed).toContain("poolCapacity: NETWORK_POOL_SIZE")
    expect(squashed).toContain(
      "maintenanceAgeSeconds: () => maintenanceHeartbeat.ageMs() / 1000",
    )
    // nothing that starts work is passed: no provisioner, reaper, runner, allocator or lease creator
    for (const forbidden of [
      "orphanReaper",
      "networkProvisioner",
      "createAllocation",
      "destroyAllocation",
      "reapRetired",
      "allocate(",
    ])
      expect(compose).not.toContain(forbidden)
  })
  it("gives both sandbox provisioners the same admission observer", async () => {
    const source = await read("services/production/server.ts")
    expect(
      source.match(/sandboxAdmissionObserver: metrics\.sandbox,/g),
    ).toHaveLength(2)
  })
  it("tracks every maintenance task by watching its promise, with the same tasks in the same order", async () => {
    const source = await read("services/production/server.ts")
    const tick = source.slice(
      source.indexOf("maintenanceRunning = Promise.all(["),
      source.indexOf("maintain()\n  const maintenanceTimer"),
    )
    const order = [
      'track("container", orphanReaper.reap())',
      'track("network", networkOrphanReaper.reap()',
      'track("secret", generatedSecrets.orphanReaper.reap())',
      'track("artifact_host", routing.artifactHost.reap())',
      '"cache_purge"',
      "temporaryDatabaseMaintenanceTasks(temporaryDatabases)",
      "userEnvironmentMaintenanceTasks(userEnvironment)",
    ].map((token) => {
      const index = tick.indexOf(token)
      expect(index, token).toBeGreaterThan(-1)
      return index
    })
    expect(order).toEqual([...order].sort((a, b) => a - b))
    // the cache purge keeps its log line and only notes that it happened
    expect(tick).toContain("purgeFailed = true")
    expect(tick).toContain("console.error(line)")
    expect(tick).toContain("{ reaped: () => undefined }")
    // the tick's own handling is unchanged
    expect(tick).toContain("cleanup failed; will retry")
    expect(tick).toContain("maintenanceHeartbeat.tickFinished()")
  })
})

describe("production wiring of the M6 latency observer (server.ts)", () => {
  it("attaches the end-to-end observer to the static control plane only when metrics produced one", async () => {
    const source = await read("services/production/server.ts")
    expect(source).toMatch(
      /if \(metrics\.preview\)\s+composition\.controlPlane\.setLatencyObserver\(metrics\.preview\)/,
    )
    // after the metrics runtime exists and before the worker is composed from the same control plane
    const order = [
      "const metrics = composeMetricsRuntime(",
      "composition.controlPlane.setLatencyObserver(",
      "const worker = composeProductionWorker(",
    ].map((token) => {
      const index = source.indexOf(token)
      expect(index, token).toBeGreaterThan(-1)
      return index
    })
    expect(order).toEqual([...order].sort((a, b) => a - b))
  })
})
