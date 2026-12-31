/**
 * Host-side run context of the P5 real tests: owned run directories, roots, ports, the
 * dedicated database, and test-owned production-server children. Everything that
 * serverCrashHarness / m12RealGvisorHarness already guarantees is reused unchanged
 * (identity-verified spawn and stop, roots inside the approved test directories, a credential-free
 * allowlisted child environment, a dedicated loopback database).
 */
import { execFileSync } from "node:child_process"
import { mkdir, readFile } from "node:fs/promises"
import path from "node:path"

import { readPostgresConfig } from "../../services/preview-api/postgres/config"
import { PgPoolDatabase } from "../../services/preview-api/postgres/database"
import {
  createOwnedRunSet,
  deriveM12ComponentPaths,
  findProductionHostMarkers,
  mountsWithin,
  protectedResourceRoots,
  readM12HarnessConfig,
  releaseOwnedRunDirectories,
  type M12RunDirectories,
} from "./m12RealGvisorHarness"
import { networkState } from "./m12ResourceAudit"
import { linuxResourceAuditOperations } from "./runM12JournalVerification"
import {
  assertDedicatedTestDatabaseUrl,
  assertRootsWithin,
  buildServerEnvironment,
  freeLoopbackPort,
  newServerNonce,
  spawnOwnedServer,
  stopOwnedServer,
  SERVER_LISTENING_MARKER,
  syntheticServerSecrets,
  teardownServerChildren,
  type OwnedServer,
  type ServerPorts,
  type ServerRoots,
  type UnverifiedChild,
} from "./serverCrashHarness"
import { childPathWith, findRunscDirectory } from "./serverReadinessHarness"

export const SERVER_ENTRY = path.resolve("services/production/server.ts")
export const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms))

export interface RealRun {
  readonly databaseUrl: string
  readonly database: PgPoolDatabase
  readonly runs: M12RunDirectories
  readonly roots: ServerRoots
  readonly childPath: string
  readonly sourceSha: string
  readonly servers: OwnedServer[]
  readonly unverified: UnverifiedChild[]
  readonly mountsBaseline: Set<string>
  readonly runDirectories: readonly string[]
  currentMounts(): Promise<string[]>
  start(input: {
    metrics: boolean
    overrides?: Record<string, string>
    maxStdoutLines?: number
  }): Promise<{
    server: OwnedServer
    ports: ServerPorts
    metricsPort: number | null
  } | null>
  awaitListening(
    server: OwnedServer,
    timeoutMs?: number,
  ): Promise<"LISTENING" | "EXITED" | "TIMEOUT">
  stop(
    server: OwnedServer,
  ): Promise<{ code: number | null; signal: NodeJS.Signals | null } | null>
  network(): Promise<{ namespaces: number; links: number; rules: number }>
  /** Keep the run directories (bundles, markers, images) when the run ends: evidence of an unexplained residue. */
  preserveRunDirectories(reason: string): void
  readonly preserveReason: () => string | null
  close(): Promise<{ preserved: number; manualInspection: boolean }>
}

export async function prepareRealRun(
  environment: NodeJS.ProcessEnv,
): Promise<RealRun> {
  if (process.getuid?.() !== 0) throw new Error("P5_NOT_ROOT")
  if ((await findProductionHostMarkers()).length > 0)
    throw new Error("P5_PRODUCTION_MARKER_PRESENT")
  const config = await readM12HarnessConfig(environment)
  const databaseUrl = assertDedicatedTestDatabaseUrl(
    environment.PEEPHOLE_B2_TEST_DATABASE_URL,
  )
  const sourceSha = execFileSync("git", ["rev-parse", "HEAD"]).toString().trim()
  const database = new PgPoolDatabase(
    readPostgresConfig({ PEEPHOLE_DATABASE_URL: databaseUrl }).pool,
  )
  const existing = await database.query<{ rows: string | null }>(
    "SELECT to_regclass('peephole_fullstack_previews')::text AS rows",
  )
  if (existing.rows[0]?.rows) {
    const count = await database.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM peephole_fullstack_previews",
    )
    if (count.rows[0]?.n !== "0") throw new Error("P5_DATABASE_NOT_EMPTY")
  }
  const runs = await createOwnedRunSet(config)
  const paths = deriveM12ComponentPaths(
    config,
    runs,
    protectedResourceRoots(environment),
  )
  const roots: ServerRoots = {
    baseRootfs: paths.baseRootfsImage,
    bundlesDir: paths.bundlesRootDir,
    runscRoot: paths.runscRootDir,
    networkLeaseDir: paths.leaseDir,
    generatedSecretRoot: paths.generatedSecretRoot,
    artifactStorageDir: path.join(runs.workspace.path, "artifacts"),
    databaseCredentialRoot: paths.databaseCredentialRoot,
    userEnvironmentRoot: paths.userEnvironmentRoot,
  }
  assertRootsWithin(roots, [
    runs.workspace.path,
    runs.runsc.path,
    runs.tmpfs.path,
    config.baseRootfs,
  ])
  for (const directory of [
    roots.bundlesDir,
    roots.runscRoot,
    roots.networkLeaseDir,
    roots.artifactStorageDir,
    roots.generatedSecretRoot,
    roots.databaseCredentialRoot,
    roots.userEnvironmentRoot,
  ])
    await mkdir(directory, { recursive: true, mode: 0o700 })
  const runDirectories = [runs.workspace.path, runs.runsc.path, runs.tmpfs.path]
  const currentMounts = async () => {
    const info = await readFile("/proc/self/mountinfo", "utf8")
    return runDirectories.flatMap((root) => mountsWithin(root, info)).sort()
  }
  const mountsBaseline = new Set(await currentMounts())
  const before = await networkState(linuxResourceAuditOperations)
  if (before.namespaces + before.links + before.rules !== 0)
    throw new Error("P5_NETWORK_BASELINE_NOT_CLEAN")
  const runscDirectory = findRunscDirectory(environment.PATH)
  if (runscDirectory === null) throw new Error("P5_RUNSC_NOT_ON_PATH")
  const childPath = childPathWith(runscDirectory)
  const servers: OwnedServer[] = []
  const unverified: UnverifiedChild[] = []
  let closed = false
  let preserveReason: string | null = null
  const secrets = syntheticServerSecrets()

  return {
    databaseUrl,
    database,
    runs,
    roots,
    childPath,
    sourceSha,
    servers,
    unverified,
    mountsBaseline,
    runDirectories,
    currentMounts,
    async start(input) {
      const ports: ServerPorts = {
        api: await freeLoopbackPort(),
        artifact: await freeLoopbackPort(),
        tlsAsk: await freeLoopbackPort(),
      }
      const metricsPort = input.metrics ? await freeLoopbackPort() : null
      const nonce = newServerNonce()
      const result = await spawnOwnedServer({
        repository: process.cwd(),
        entry: SERVER_ENTRY,
        maxStdoutLines: input.maxStdoutLines,
        captureStderr: {
          maxLines: 400,
          secrets: [
            databaseUrl,
            secrets.sessionSigningSecret,
            secrets.oauthClientSecret,
            secrets.oauthStateSecret,
          ],
        },
        environment: buildServerEnvironment({
          databaseUrl,
          roots,
          ports,
          secrets,
          nonce,
          overrides: {
            PATH: childPath,
            ...(metricsPort !== null
              ? {
                  PEEPHOLE_METRICS: "1",
                  PEEPHOLE_METRICS_PORT: String(metricsPort),
                }
              : {}),
            ...(input.overrides ?? {}),
          },
        }),
        nonce,
      })
      if (result.kind === "UNVERIFIED") {
        unverified.push(result.unverified)
        return null
      }
      servers.push(result.server)
      return { server: result.server, ports, metricsPort }
    },
    async awaitListening(server, timeoutMs = 180_000) {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (
          server.stdoutLines.some((l) => l.startsWith(SERVER_LISTENING_MARKER))
        )
          return "LISTENING"
        if (server.child.exitCode !== null || server.child.signalCode !== null)
          return "EXITED"
        await sleep(250)
      }
      return "TIMEOUT"
    },
    stop: (server) => stopOwnedServer(server),
    network: () => networkState(linuxResourceAuditOperations),
    preserveRunDirectories(reason) {
      preserveReason ??= reason
    },
    preserveReason: () => preserveReason,
    async close() {
      if (closed) return { preserved: 0, manualInspection: false }
      closed = true
      const { manualInspection } = await teardownServerChildren({
        servers,
        unverified,
        environment,
      })
      await database.close()
      if (manualInspection) return { preserved: 3, manualInspection: true }
      // an unexplained residue: the directories are the evidence, nothing is released or removed
      if (preserveReason !== null)
        return { preserved: 3, manualInspection: false }
      const preserved = await releaseOwnedRunDirectories([
        runs.workspace,
        runs.runsc,
        runs.tmpfs,
      ])
      return { preserved: preserved.length, manualInspection: false }
    },
  }
}
