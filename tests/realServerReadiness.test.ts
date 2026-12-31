/**
 * Real production server /healthz + /readyz validation, R0-R3 (Linux opt-in ONLY).
 *
 * Skipped unless PEEPHOLE_B2_REAL_SERVER_READINESS, PEEPHOLE_B2_REAL_SERVER_CRASH,
 * PEEPHOLE_REAL_GVISOR_TESTS and PEEPHOLE_M12_REAL_GVISOR_TESTS are each exactly
 * "1" on Linux. Runs the unmodified services/production/server.ts as a
 * harness-owned child (the same identity-verified spawn/stop/teardown helpers as
 * tests/realServerCrashRecovery.test.ts, which this file does not modify) on a
 * separately approved, credential-free, non-Production VM, against the M12 test
 * roots and a dedicated empty loopback test database. No GitHub fixture, no
 * preview, no tenant database. See docs/M12_REAL_GVISOR_VERIFICATION.md.
 *
 * Phases (executed in this order, one server at a time):
 *   R0  start the real server, /healthz answers.
 *   R1  /readyz is 200 {"ready":true} for a 30 s soak, no readiness flapping.
 *   R3  SIGTERM: the shutdown readiness line precedes "received SIGTERM", no
 *       request started after that line is answered "ready", clean exit, no
 *       residue. HTTP 503 during the drain is recorded, never required, and
 *       the harness never closes a connection to avoid seeing a response.
 *   R2  a second server whose host-disk reserve (child environment only) leaves
 *       the startup probe passing but refuses a real job: /readyz is 503. No
 *       disk is filled. If the arithmetic or the production allocator rule does
 *       not hold before or after the phase, the result is INCONCLUSIVE.
 *
 * The preflight of the production server needs net.ipv4.ip_forward=1; the
 * operator sets and restores it around the run. This test never changes it.
 * Verdict logic lives in tests/support/serverReadinessHarness.ts (portable tests).
 */
import { execFile, execFileSync } from "node:child_process"
import { mkdir, readFile, readdir, statfs } from "node:fs/promises"
import path from "node:path"
import { afterAll, describe, expect, it } from "vitest"

import { readPostgresConfig } from "../services/preview-api/postgres/config"
import { PgPoolDatabase } from "../services/preview-api/postgres/database"
import { expectedJobOutsideBytes } from "../services/preview-worker/gvisor/gvisorSandboxProvisioner"
import {
  DEFAULT_SANDBOX_DISK_LIMIT_BYTES,
  LoopbackSandboxDiskManager,
} from "../services/preview-worker/gvisor/sandboxDisk"
import {
  createOwnedRunSet,
  deriveM12ComponentPaths,
  findProductionHostMarkers,
  mountsWithin,
  protectedResourceRoots,
  readM12HarnessConfig,
  releaseOwnedRunDirectories,
  type M12RunDirectories,
} from "./support/m12RealGvisorHarness"
import { networkState } from "./support/m12ResourceAudit"
import { linuxResourceAuditOperations } from "./support/runM12JournalVerification"
import {
  assertDedicatedTestDatabaseUrl,
  assertRootsWithin,
  buildServerEnvironment,
  freeLoopbackPort,
  newServerNonce,
  SERVER_LISTENING_MARKER,
  spawnOwnedServer,
  stopOwnedServer,
  syntheticServerSecrets,
  teardownServerChildren,
  type OwnedServer,
  type ServerPorts,
  type ServerRoots,
  type UnverifiedChild,
} from "./support/serverCrashHarness"
import {
  childPathWith,
  classifyDiskCondition,
  classifyR0,
  classifyCleanup,
  classifyR1,
  classifyR2,
  classifyR2Final,
  classifyR3,
  computeDiskReserve,
  findRunscDirectory,
  formatReadinessEvidence,
  hasShutdownReadinessLine,
  probeEndpoint,
  realServerReadinessEnabled,
  runscContainerCount,
  type Classified,
  type DiskSnapshot,
  type ProbeOutcome,
  type R3Request,
  type ReadinessEvidence,
  type ReadinessScenario,
  type ResidueCounts,
  type ServerExit,
} from "./support/serverReadinessHarness"

const ENTRY = path.resolve("services/production/server.ts")
const LISTEN_TIMEOUT_MS = 180_000
const SOAK_SAMPLES = 30
const MIN_SOAK_SAMPLES = 25
const R2_SAMPLES = 10
const MIN_R2_SAMPLES = 8
/** Executed order; each scenario reports under its own name. */
const ORDER: readonly ReadinessScenario[] = ["R0", "R1", "R3", "R2"]

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function entryCount(directory: string): Promise<number | null> {
  try {
    return (await readdir(directory)).length
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? 0 : null
  }
}

function runscContainers(runscRoot: string): Promise<number | null> {
  return new Promise((resolve) => {
    execFile(
      "runsc",
      ["--root", runscRoot, "list", "--format", "json"],
      { timeout: 15_000, maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        // A failed or timed-out command is unknown, never zero. The output of a
        // successful one is judged by the shared contract: empty or malformed
        // output is not "no containers".
        if (error) return resolve(null)
        resolve(
          runscContainerCount({
            exitCode: 0,
            timedOut: false,
            stdout: stdout.toString(),
          }),
        )
      },
    )
  })
}

class ReadinessStop extends Error {
  constructor(
    readonly scenario: ReadinessScenario,
    readonly result: Classified,
  ) {
    super(`READINESS_${result.verdict}_${scenario}_${result.code}`)
  }
}

describe.skipIf(!realServerReadinessEnabled(process.env))(
  "Real production server readiness R0-R3 (Linux opt-in, test-owned server child)",
  () => {
    const servers: OwnedServer[] = []
    const unverified: UnverifiedChild[] = []
    let runs: M12RunDirectories | undefined
    let database: PgPoolDatabase | undefined

    afterAll(async () => {
      // Every signal is preceded by a full identity re-verification; a child
      // whose identity cannot be proven is never signalled and keeps the roots.
      const { manualInspection } = await teardownServerChildren({
        servers,
        unverified,
        environment: process.env,
      })
      await database?.close()
      if (!runs) return
      if (manualInspection) {
        process.stdout.write(
          "[b2-server-readiness-manual-inspection] a server child could not be proven stopped; test roots preserved\n",
        )
        return
      }
      const preserved = await releaseOwnedRunDirectories([
        runs.workspace,
        runs.runsc,
        runs.tmpfs,
      ])
      if (preserved.length > 0)
        process.stdout.write(
          `[b2-server-readiness-preserved] ${String(preserved.length)} run directories kept for inspection\n`,
        )
    })

    it(
      "R0 start, R1 ready, R3 shutdown, R2 not ready by disk headroom",
      async () => {
        // ---------------------------------------------------------- preflight
        expect(process.getuid?.()).toBe(0)
        expect(await findProductionHostMarkers()).toEqual([])
        const config = await readM12HarnessConfig(process.env)
        const databaseUrl = assertDedicatedTestDatabaseUrl(
          process.env.PEEPHOLE_B2_TEST_DATABASE_URL,
        )
        const sourceSha = execFileSync("git", ["rev-parse", "HEAD"])
          .toString()
          .trim()
        database = new PgPoolDatabase(
          readPostgresConfig({ PEEPHOLE_DATABASE_URL: databaseUrl }).pool,
        )
        const existing = await database.query<{ rows: string | null }>(
          "SELECT to_regclass('peephole_fullstack_previews')::text AS rows",
        )
        if (existing.rows[0]?.rows) {
          const count = await database.query<{ n: string }>(
            "SELECT count(*)::text AS n FROM peephole_fullstack_previews",
          )
          // The startup reconciler acts on every row: refuse any non-empty database.
          expect(count.rows[0]?.n).toBe("0")
        }

        runs = await createOwnedRunSet(config)
        const paths = deriveM12ComponentPaths(
          config,
          runs,
          protectedResourceRoots(process.env),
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

        const runDirectories = [
          runs.workspace.path,
          runs.runsc.path,
          runs.tmpfs.path,
        ]
        const currentMounts = async () => {
          const info = await readFile("/proc/self/mountinfo", "utf8")
          return runDirectories
            .flatMap((root) => mountsWithin(root, info))
            .sort()
        }
        const baselineMounts = new Set(await currentMounts())
        // Every Peephole-shaped network object must be attributable to this run.
        expect(await networkState(linuxResourceAuditOperations)).toEqual({
          namespaces: 0,
          links: 0,
          rules: 0,
        })

        // One audit for R3 and R2. Anything that cannot be read is null (never
        // zero): entries are counted against the idle baseline of the running
        // server, mounts and network objects against the pre-start baseline.
        const entryRoots = [
          roots.bundlesDir,
          roots.networkLeaseDir,
          roots.generatedSecretRoot,
          roots.databaseCredentialRoot,
          roots.userEnvironmentRoot,
        ] as const
        const idleEntryCounts = () => Promise.all(entryRoots.map(entryCount))
        const attempt = async <T>(
          read: () => Promise<T>,
        ): Promise<T | null> => {
          try {
            return await read()
          } catch {
            return null
          }
        }
        const auditResidue = async (
          idle: ReadonlyArray<number | null>,
        ): Promise<ResidueCounts> => {
          const delta = async (index: number) => {
            const before = idle[index] ?? null
            const now = await entryCount(entryRoots[index] as string)
            return now === null || before === null
              ? null
              : Math.max(0, now - before)
          }
          const mounts = await attempt(async () => {
            const info = await readFile("/proc/self/mountinfo", "utf8")
            return runDirectories.flatMap((root) => mountsWithin(root, info))
          })
          const network = await attempt(() =>
            networkState(linuxResourceAuditOperations),
          )
          return {
            bundles: await delta(0),
            networkLeases: await delta(1),
            generatedSecrets: await delta(2),
            databaseCredentials: await delta(3),
            userEnvironment: await delta(4),
            containers: await runscContainers(roots.runscRoot),
            newMounts:
              mounts === null
                ? null
                : mounts.filter((mount) => !baselineMounts.has(mount)).length,
            namespaces: network?.namespaces ?? null,
            links: network?.links ?? null,
            firewallRules: network?.rules ?? null,
          }
        }
        /** A stop whose identity cannot be re-proven signals nothing: not verified. */
        const stopServer = async (
          server: OwnedServer,
        ): Promise<{ verified: boolean; exit: ServerExit | null }> => {
          try {
            return { verified: true, exit: await stopOwnedServer(server) }
          } catch {
            return { verified: false, exit: null }
          }
        }

        const ports: ServerPorts = {
          api: await freeLoopbackPort(),
          artifact: await freeLoopbackPort(),
          tlsAsk: await freeLoopbackPort(),
        }
        const secrets = syntheticServerSecrets()
        const nonces: string[] = []
        const forbidden = [
          databaseUrl,
          secrets.sessionSigningSecret,
          secrets.oauthClientSecret,
          secrets.oauthStateSecret,
        ]
        const done = new Set<ReadinessScenario>()
        const emit = (
          scenario: ReadinessScenario,
          verdict: ReadinessEvidence["verdict"],
          code: string,
          detail?: ReadinessEvidence["detail"],
          stage?: ReadinessEvidence["stage"],
        ): void => {
          process.stdout.write(
            `${formatReadinessEvidence(
              {
                schema: "peephole-b2-server-readiness/v1",
                scenario,
                verdict,
                ...(stage ? { stage } : {}),
                code,
                sourceSha,
                ...(detail ? { detail } : {}),
              },
              [...forbidden, ...nonces],
            )}\n`,
          )
        }
        /** Records the result; anything but PASS stops the run, marks the rest NOT_RUN. */
        const conclude = (
          scenario: ReadinessScenario,
          result: Classified,
          detail?: ReadinessEvidence["detail"],
          stage?: ReadinessEvidence["stage"],
        ): void => {
          done.add(scenario)
          emit(scenario, result.verdict, result.code, detail, stage)
          if (result.verdict === "PASS") return
          for (const rest of ORDER)
            if (!done.has(rest))
              emit(rest, "NOT_RUN", "PREVIOUS_SCENARIO_NOT_PASS")
          throw new ReadinessStop(scenario, result)
        }

        // The server's startup reaper and provisioner need runsc on PATH. It is
        // not installed system-wide on the test host: add only its directory.
        const runscDirectory = findRunscDirectory(process.env.PATH)
        if (runscDirectory === null)
          conclude("R0", { verdict: "INCONCLUSIVE", code: "RUNSC_NOT_ON_PATH" })
        const childPath = childPathWith(runscDirectory)

        const start = async (
          overrides: Record<string, string> = {},
        ): Promise<OwnedServer | null> => {
          const nonce = newServerNonce()
          nonces.push(nonce)
          const result = await spawnOwnedServer({
            repository: process.cwd(),
            entry: ENTRY,
            environment: buildServerEnvironment({
              databaseUrl,
              roots,
              ports,
              secrets,
              nonce,
              overrides: { PATH: childPath, ...overrides },
            }),
            nonce,
          })
          if (result.kind === "UNVERIFIED") {
            // Never signalled; roots are preserved by afterAll while it lives.
            unverified.push(result.unverified)
            return null
          }
          servers.push(result.server)
          return result.server
        }
        const awaitListening = async (
          server: OwnedServer,
        ): Promise<"LISTENING" | "EXITED" | "TIMEOUT"> => {
          const deadline = Date.now() + LISTEN_TIMEOUT_MS
          while (Date.now() < deadline) {
            if (
              server.stdoutLines.some((line) =>
                line.startsWith(SERVER_LISTENING_MARKER),
              )
            )
              return "LISTENING"
            if (
              server.child.exitCode !== null ||
              server.child.signalCode !== null
            )
              return "EXITED"
            await sleep(250)
          }
          return "TIMEOUT"
        }
        const probe = (endpoint: string) => probeEndpoint(ports.api, endpoint)

        // ------------------------------------------------------- R0: start + healthz
        const serverA = await start()
        if (serverA === null)
          return conclude("R0", {
            verdict: "INCONCLUSIVE",
            code: "SERVER_IDENTITY_UNVERIFIED",
          })
        const listening = await awaitListening(serverA)
        if (listening !== "LISTENING")
          return conclude("R0", {
            verdict: "INCONCLUSIVE",
            code:
              listening === "EXITED"
                ? "SERVER_EXITED_BEFORE_LISTENING"
                : "SERVER_NOT_LISTENING",
          })
        conclude("R0", classifyR0(await probe("/healthz")))

        // ----------------------------------------------- R1: ready, 30 s soak
        let warmupAttempts = 0
        let warmupReached = false
        while (warmupAttempts < 40 && !warmupReached) {
          warmupAttempts += 1
          const outcome = await probe("/readyz")
          if (outcome.kind === "http" && outcome.status === 200)
            warmupReached = true
          else await sleep(1_000)
        }
        const soak: ProbeOutcome[] = []
        if (warmupReached)
          for (let index = 0; index < SOAK_SAMPLES; index += 1) {
            await sleep(1_000)
            soak.push(await probe("/readyz"))
          }
        conclude(
          "R1",
          classifyR1({
            healthz: await probe("/healthz"),
            warmupAttempts,
            warmupReached,
            soak,
            minSamples: MIN_SOAK_SAMPLES,
            stdoutLines: [...serverA.stdoutLines],
          }),
          { warmupAttempts, soakSamples: soak.length },
        )

        // ------------------------------------------------- R3: SIGTERM, drain, exit
        const warm = await probe("/readyz")
        if (warm.kind !== "http" || warm.status !== 200)
          conclude("R3", {
            verdict: "INCONCLUSIVE",
            code: "R3_NOT_READY_BEFORE",
          })
        // Idle baseline: what a ready, idle server legitimately keeps in its roots.
        const idleEntries = await idleEntryCounts()
        const requests: R3Request[] = []
        let exited = false
        void serverA.exited.then(() => {
          exited = true
        })
        // An unprovable identity sends no signal, so nothing will drain: stop probing.
        let stopUnverified = false
        const stopping = stopServer(serverA).then((result) => {
          stopUnverified = !result.verified
          return result
        })
        const drainDeadline = Date.now() + 120_000
        while (!exited && !stopUnverified && Date.now() < drainDeadline) {
          // Flag before the request starts: only requests that began after the
          // harness saw the transition line are held to "never ready".
          const afterShutdownLog = hasShutdownReadinessLine(serverA.stdoutLines)
          requests.push({
            afterShutdownLog,
            outcome: await probeEndpoint(ports.api, "/readyz", 2_000),
          })
          await sleep(10)
        }
        const stoppedA = await stopping
        const residue = await auditResidue(idleEntries)
        const r3 = classifyR3({
          stdoutLines: [...serverA.stdoutLines],
          requests,
          stopVerified: stoppedA.verified,
          exit: stoppedA.exit,
          residue,
        })
        conclude("R3", r3, {
          requestsAfterLog: r3.requestsAfterLog,
          httpDuringDrain: r3.httpDuringDrain,
          ...residue,
        })

        // ------------------------------- R2: not ready by disk headroom, no disk filled
        const freeBytes = async () => {
          const stats = await statfs(roots.bundlesDir)
          return Number(stats.bavail) * Number(stats.bsize)
        }
        const hardBytes = DEFAULT_SANDBOX_DISK_LIMIT_BYTES
        const jobBytes = await expectedJobOutsideBytes(roots.baseRootfs)
        const computed = computeDiskReserve({
          freeBytes: await freeBytes(),
          hardBytes,
          jobBytes,
        })
        if (!computed.ok) return conclude("R2", computed.result)
        const { reserveBytes } = computed
        // The production allocator rule with the same numbers, read-only.
        const allocator = new LoopbackSandboxDiskManager({
          bundlesRootDir: roots.bundlesDir,
          hardLimitBytes: hardBytes,
          minimumHostReserveBytes: reserveBytes,
        })
        const snapshot = async (): Promise<DiskSnapshot> => ({
          freeBytes: await freeBytes(),
          admitsZero: await allocator.hasAdmissionHeadroom(0),
          admitsJob: await allocator.hasAdmissionHeadroom(jobBytes),
        })
        const before = await snapshot()
        // Do not start a server for a computation that does not hold. A held
        // precondition records nothing: R2 reports once, after the observation.
        const precondition = classifyDiskCondition({
          hardBytes,
          reserveBytes,
          jobBytes,
          before,
          after: before,
        })
        if (precondition.verdict !== "PASS") return conclude("R2", precondition)

        const serverB = await start({
          PEEPHOLE_HOST_DISK_RESERVE_BYTES: String(reserveBytes),
        })
        if (serverB === null)
          return conclude("R2", {
            verdict: "INCONCLUSIVE",
            code: "SERVER_IDENTITY_UNVERIFIED",
          })
        // The startup preflight must admit the server: it has to reach listening.
        if ((await awaitListening(serverB)) !== "LISTENING")
          return conclude("R2", {
            verdict: "INCONCLUSIVE",
            code: "R2_SERVER_NOT_STARTED",
          })
        const idleEntriesB = await idleEntryCounts()
        const healthzB = await probe("/healthz")
        const samples: ProbeOutcome[] = []
        for (let index = 0; index < R2_SAMPLES; index += 1) {
          await sleep(1_000)
          samples.push(await probe("/readyz"))
        }
        const after = await snapshot()
        const condition = classifyDiskCondition({
          hardBytes,
          reserveBytes,
          jobBytes,
          before,
          after,
        })
        const r2 = classifyR2({
          condition,
          healthz: healthzB,
          samples,
          minSamples: MIN_R2_SAMPLES,
          stdoutLines: [...serverB.stdoutLines],
        })
        // The readiness observation is final at this point; cleanup is judged
        // and recorded on its own and can never replace a failed observation.
        const stoppedB = await stopServer(serverB)
        const residueB = await auditResidue(idleEntriesB)
        const cleanup = classifyCleanup("R2", {
          stopVerified: stoppedB.verified,
          exit: stoppedB.exit,
          residue: residueB,
        })
        emit(
          "R2",
          r2.verdict,
          r2.code,
          { samples: samples.length },
          "OBSERVATION",
        )
        emit(
          "R2",
          cleanup.verdict,
          cleanup.code,
          {
            serverExitCode: stoppedB.exit?.code ?? null,
            serverExitBySignal: stoppedB.exit
              ? stoppedB.exit.signal === null
                ? 0
                : 1
              : null,
            ...residueB,
          },
          "CLEANUP",
        )
        conclude(
          "R2",
          classifyR2Final({ observation: r2, cleanup }),
          { samples: samples.length },
          "FINAL",
        )
      },
      25 * 60_000,
    )
  },
)
