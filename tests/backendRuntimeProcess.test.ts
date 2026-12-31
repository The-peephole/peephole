import { mkdtemp, readFile, readdir, rm } from "node:fs/promises"
import { createServer, type Server } from "node:net"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  BackendRuntimeExitedBeforeReadyError,
  BackendRuntimeReadinessTimeoutError,
  GVisorBackendRuntimeProcess,
} from "../services/preview-worker/gvisor/backendRuntimeProcess"
import {
  DATABASE_CREDENTIAL_FILE_NAME,
  TmpfsDatabaseCredentialFilesystem,
} from "../services/preview-worker/gvisor/databaseCredentialFilesystem"
import { TmpfsGeneratedSecretFilesystem } from "../services/preview-worker/gvisor/generatedSecretFilesystem"
import { runtimeFailureDetail } from "../services/backend-runtime-api/diagnostics"
import {
  BOOTSTRAP_FAILED,
  BOOTSTRAP_READY,
  APPLICATION_STARTED,
} from "../services/preview-worker/gvisor/bootstrapDiagnostics"
import {
  TENANT_DATABASE_HOST,
  TENANT_DATABASE_PORT,
} from "../core/backendDatabase/databaseUrl"
import {
  deriveTemporaryDatabaseObjectName,
  mintTemporaryDatabaseResourceId,
} from "../core/backendDatabase/resourceIdentity"
import { createOpaqueSecretValue } from "../core/backendSecrets/generatedSecretValue"
import type { GVisorPreviewWorkspace } from "../services/preview-worker/gvisor/gvisorWorkspace"
import type {
  ProcessRunner,
  ProcessRunResult,
} from "../services/preview-worker/gvisor/processRunner"
import type { BackendRuntimePlan } from "../types/backendRuntime"
import type { GeneratedSecretMaterial } from "../types/backendRuntimeSecrets"
import type { TemporaryDatabaseRuntimeCredentialMaterial } from "../types/temporaryDatabase"
import { PendingSignalProcessRunner } from "./support/pendingSignalProcessRunner"

const SECRET_MARKER = "M10BMarker_7Hn9-Q"
// The credential's resourceId (below, in databaseCredential()) is fixed via
// a deterministic entropy source -- derive the URL's username/database from
// it here too, rather than an unrelated literal, so the credential the
// runtime is asked to deliver is one `serializeDatabaseCredentialMaterial`
// (M11-C3 review correction) would actually accept.
const DATABASE_RESOURCE_ID = mintTemporaryDatabaseResourceId(() =>
  new Uint8Array(14).fill(5),
)
const DATABASE_OBJECT_NAME =
  deriveTemporaryDatabaseObjectName(DATABASE_RESOURCE_ID)
const DATABASE_URL_MARKER = `postgresql://${DATABASE_OBJECT_NAME}:M11CMarker_7Hn9-Q@${TENANT_DATABASE_HOST}:${String(TENANT_DATABASE_PORT)}/${DATABASE_OBJECT_NAME}`

const plan: BackendRuntimePlan = {
  contractVersion: "backend-v1",
  repository: {
    repositoryId: 1,
    owner: "acme",
    name: "web",
    commitSha: "a".repeat(40),
  },
  sourceRoot: "backend",
  adapterId: "express-node-npm-v1",
  packageManager: "npm",
  install: { command: "npm", args: ["ci"] },
  start: { command: "node", args: ["src/server.js"] },
  internalPort: 3000,
  platformEnvironment: {
    PORT: "3000",
    HOST: "0.0.0.0",
    NODE_ENV: "production",
  },
  generatedSecretNames: [],
  databaseRequirement: null,
  userEnvironmentNames: [],
}

const secretPlan: BackendRuntimePlan = {
  ...plan,
  generatedSecretNames: ["SESSION_SECRET"],
}

const databasePlan: BackendRuntimePlan = {
  ...plan,
  databaseRequirement: { name: "DATABASE_URL" },
}

const databaseAndSecretPlan: BackendRuntimePlan = {
  ...secretPlan,
  databaseRequirement: { name: "DATABASE_URL" },
}

function databaseCredential(
  runtimeId = "job-backend",
  url = DATABASE_URL_MARKER,
): TemporaryDatabaseRuntimeCredentialMaterial {
  return {
    runtimeId,
    resourceId: DATABASE_RESOURCE_ID,
    databaseUrl: createOpaqueSecretValue(url),
  }
}

class FakeProcessRunner implements ProcessRunner {
  readonly calls: Array<{ command: string; args: string[] }> = []
  private runResolve: ((result: ProcessRunResult) => void) | null = null
  crashResult: ProcessRunResult | null = null
  killResult: ProcessRunResult = {
    exitCode: 0,
    timedOut: false,
    stdout: "",
    stderr: "",
  }
  deleteResult: ProcessRunResult = {
    exitCode: 0,
    timedOut: false,
    stdout: "",
    stderr: "",
  }
  killThrows = false
  onKill: (() => void | Promise<void>) | null = null
  onDelete: (() => void) | null = null
  finishRun(
    result: ProcessRunResult = {
      exitCode: 0,
      timedOut: false,
      stdout: "",
      stderr: "",
    },
  ): void {
    this.runResolve?.(result)
    this.runResolve = null
  }
  /** Models whether the sandboxed process actually reacts to the delivered
   * signal. Real SIGKILL always does; a test proving SIGTERM's bounded grace
   * period sets this to false to model a process that never exits on its
   * own, so `stop()` must still reach `delete --force` within the configured
   * grace bound rather than hanging. */
  killResolvesRun = true

  async run(command: string, args: string[]): Promise<ProcessRunResult> {
    this.calls.push({ command, args })
    if (args.includes("kill")) {
      if (this.onKill) await this.onKill()
      if (this.killThrows) throw new Error("kill failed")
      if (
        this.killResolvesRun &&
        this.killResult.exitCode === 0 &&
        !this.killResult.timedOut
      ) {
        this.runResolve?.({
          exitCode: 137,
          timedOut: false,
          stdout: "",
          stderr: "",
        })
        this.runResolve = null
      }
      return this.killResult
    }
    if (args.includes("delete")) {
      this.onDelete?.()
      return this.deleteResult
    }
    if (args.includes("run")) {
      if (this.crashResult) return this.crashResult
      return new Promise<ProcessRunResult>((resolve) => {
        this.runResolve = resolve
      })
    }
    return { exitCode: 0, timedOut: false, stdout: "", stderr: "" }
  }
}

function fakeWorkspace(
  bundleDir: string,
  peerIp: string,
  options: {
    ensureIngressOnlyNetworkNamespace?: GVisorPreviewWorkspace["ensureIngressOnlyNetworkNamespace"]
  } = {},
): GVisorPreviewWorkspace {
  const containers = new Set<string>()
  return {
    id: "job-backend",
    rootDir: path.join(bundleDir, "rootfs", "workspace"),
    bundleDir,
    remainingMs: () => 60_000,
    normalizeExtractedTree: async () => undefined,
    destroy: async () => undefined,
    registerContainer: (id) => containers.add(id),
    unregisterContainer: (id) => containers.delete(id),
    listContainers: () => Array.from(containers),
    ensureNetworkNamespace: async () => "/var/run/netns/fake-egress",
    ensureIngressOnlyNetworkNamespace:
      options.ensureIngressOnlyNetworkNamespace ??
      (async () => ({
        path: "/var/run/netns/fake-ingress",
        peerIp,
      })),
  }
}

describe("GVisorBackendRuntimeProcess", () => {
  let server: Server
  let port: number
  let bundleDir: string
  let secretRoot: string
  let dbCredentialRoot: string

  beforeEach(async () => {
    server = createServer((socket) => socket.end())
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve)
    })
    const address = server.address()
    if (!address || typeof address === "string") {
      throw new Error("Expected a bound TCP address.")
    }
    port = address.port
    bundleDir = await mkdtemp(
      path.join(os.tmpdir(), "peephole-backend-runtime-"),
    )
    secretRoot = await mkdtemp(
      path.join(os.tmpdir(), "peephole-runtime-secrets-"),
    )
    dbCredentialRoot = await mkdtemp(
      path.join(os.tmpdir(), "peephole-runtime-db-credentials-"),
    )
  })

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(bundleDir, { recursive: true, force: true })
    await rm(secretRoot, { recursive: true, force: true })
    await rm(dbCredentialRoot, { recursive: true, force: true })
  })

  function databaseCredentialFilesystem() {
    return new TmpfsDatabaseCredentialFilesystem({
      rootDir: dbCredentialRoot,
      verifyMemoryBackedRoot: async () => undefined,
      setOwnership: async () => undefined,
    })
  }

  it("becomes ready once the internal port accepts a connection", async () => {
    const processRunner = new FakeProcessRunner()
    const runtime = new GVisorBackendRuntimeProcess({
      processRunner,
      resolveDnsConfig: () => ({ source: "/etc/resolv.conf", nameservers: [] }),
    })
    const handle = await runtime.start(fakeWorkspace(bundleDir, "127.0.0.1"), {
      ...plan,
      internalPort: port,
    })

    await expect(handle.waitUntilReady(2_000)).resolves.toBeUndefined()

    await handle.stop()
    expect(processRunner.calls.some((call) => call.args.includes("kill"))).toBe(
      true,
    )
    expect(
      processRunner.calls.some((call) => call.args.includes("delete")),
    ).toBe(true)
  })

  it("classifies material filesystem failure without changing the original exception", async () => {
    const sensitive = new Error("E-SENSITIVE")
    const runtime = new GVisorBackendRuntimeProcess({
      generatedSecretFilesystem: {
        rootDir: secretRoot,
        create: async () => {
          throw sensitive
        },
        remove: async () => {},
      },
    })
    const error = await runtime
      .start(fakeWorkspace(bundleDir, "127.0.0.1"), secretPlan, {
        runtimeId: "job-backend",
        values: new Map([
          ["SESSION_SECRET", createOpaqueSecretValue(SECRET_MARKER)],
        ]),
      })
      .catch((caught: unknown) => caught)
    expect(error).toBe(sensitive)
    expect(runtimeFailureDetail(error)).toEqual({
      failureStep: "MATERIAL_FILESYSTEM",
      exitCode: null,
      startupCleanupFailed: false,
    })
    expect(JSON.stringify(runtimeFailureDetail(error))).not.toContain(
      "E-SENSITIVE",
    )
  })

  it("reports the original start step before starter rollback hangs or fails", async () => {
    const order: string[] = []
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const runtime = new GVisorBackendRuntimeProcess({
      generatedSecretFilesystem: {
        rootDir: secretRoot,
        create: async () => path.join(secretRoot, "job-backend"),
        remove: async () => {
          order.push("rollback")
          await gate
          throw new Error("E-SENSITIVE")
        },
      },
    })
    const observed = vi.fn(() => {
      order.push("primary")
    })
    const running = runtime
      .start(
        fakeWorkspace(bundleDir, "127.0.0.1", {
          ensureIngressOnlyNetworkNamespace: async () => {
            throw new Error("E-SENSITIVE")
          },
        }),
        secretPlan,
        {
          runtimeId: "job-backend",
          values: new Map([
            ["SESSION_SECRET", createOpaqueSecretValue(SECRET_MARKER)],
          ]),
        },
        null,
        null,
        observed,
      )
      .catch((error: unknown) => error)
    await vi.waitFor(() => expect(order).toEqual(["primary", "rollback"]))
    expect(observed).toHaveBeenCalledExactlyOnceWith(
      {
        failureStep: "NAMESPACE_NETWORK",
        exitCode: null,
        startupCleanupFailed: false,
      },
      "RUNTIME_START_FAILED",
    )
    release()
    expect(runtimeFailureDetail(await running)).toEqual({
      failureStep: "NAMESPACE_NETWORK",
      exitCode: null,
      startupCleanupFailed: true,
    })
  })

  it("does not let a starter failure observer prevent rollback", async () => {
    const remove = vi.fn(async () => {})
    const runtime = new GVisorBackendRuntimeProcess({
      generatedSecretFilesystem: {
        rootDir: secretRoot,
        create: async () => path.join(secretRoot, "job-backend"),
        remove,
      },
    })
    await expect(
      runtime.start(
        fakeWorkspace(bundleDir, "127.0.0.1", {
          ensureIngressOnlyNetworkNamespace: async () => {
            throw new Error("E-SENSITIVE")
          },
        }),
        secretPlan,
        {
          runtimeId: "job-backend",
          values: new Map([
            ["SESSION_SECRET", createOpaqueSecretValue(SECRET_MARKER)],
          ]),
        },
        null,
        null,
        () => {
          throw new Error("E-SINK-SENSITIVE")
        },
      ),
    ).rejects.toThrow("E-SENSITIVE")
    expect(remove).toHaveBeenCalledOnce()
  })

  it("observes an unrequested exit before automatic container cleanup", async () => {
    const order: string[] = []
    const runner = new FakeProcessRunner()
    runner.crashResult = {
      exitCode: 23,
      timedOut: false,
      stdout: "E-SENSITIVE",
      stderr: "E-SENSITIVE",
    }
    runner.onDelete = () => {
      order.push("cleanup")
    }
    const runtime = new GVisorBackendRuntimeProcess({ processRunner: runner })
    const observer = vi.fn(() => {
      order.push("primary")
    })
    const handle = await runtime.start(
      fakeWorkspace(bundleDir, "127.0.0.1"),
      { ...plan, internalPort: 1 },
      null,
      null,
      null,
      observer,
    )
    await expect(handle.waitUntilReady(100)).rejects.toBeInstanceOf(
      BackendRuntimeExitedBeforeReadyError,
    )
    expect(order.slice(0, 2)).toEqual(["primary", "cleanup"])
    expect(observer).toHaveBeenCalledExactlyOnceWith(
      {
        failureStep: "RUNSC_EXIT_UNVERIFIED",
        exitCode: 23,
        startupCleanupFailed: false,
      },
      "RUNTIME_START_FAILED",
    )
    await handle.stop()
  })

  it("does not report a requested Stop as an unexpected process exit", async () => {
    const observer = vi.fn()
    const runtime = new GVisorBackendRuntimeProcess({
      processRunner: new FakeProcessRunner(),
    })
    const handle = await runtime.start(
      fakeWorkspace(bundleDir, "127.0.0.1"),
      { ...plan, internalPort: port },
      null,
      null,
      null,
      observer,
    )
    await handle.waitUntilReady(100)
    await handle.stop()
    expect(observer).not.toHaveBeenCalled()
  })

  it("distinguishes namespace setup from config.json preparation", async () => {
    const runtime = new GVisorBackendRuntimeProcess({
      processRunner: new FakeProcessRunner(),
    })
    const networkError = await runtime
      .start(
        fakeWorkspace(bundleDir, "127.0.0.1", {
          ensureIngressOnlyNetworkNamespace: async () => {
            throw new Error("E-SENSITIVE")
          },
        }),
        plan,
      )
      .catch((error: unknown) => error)
    expect(runtimeFailureDetail(networkError)?.failureStep).toBe(
      "NAMESPACE_NETWORK",
    )
    const ociError = await runtime
      .start(
        fakeWorkspace(path.join(bundleDir, "missing-directory"), "127.0.0.1"),
        plan,
      )
      .catch((error: unknown) => error)
    expect(runtimeFailureDetail(ociError)?.failureStep).toBe("OCI_PREPARATION")
  })

  it.each(["throw", "reject"])(
    "distinguishes a process-runner %s from an unobserved sandbox exit",
    async (mode) => {
      const runner = new FakeProcessRunner()
      const original = runner.run.bind(runner)
      vi.spyOn(runner, "run").mockImplementation((command, args) => {
        if (args.includes("run")) {
          if (mode === "throw") throw new Error("E-SENSITIVE")
          return Promise.reject(new Error("E-SENSITIVE"))
        }
        return original(command, args)
      })
      const runtime = new GVisorBackendRuntimeProcess({ processRunner: runner })
      const handle = await runtime.start(
        fakeWorkspace(bundleDir, "127.0.0.1"),
        {
          ...plan,
          internalPort: 1,
        },
      )
      const error = await handle
        .waitUntilReady(100)
        .catch((caught: unknown) => caught)
      expect(runtimeFailureDetail(error)).toEqual({
        failureStep: "RUNSC_EXECUTION_REJECTED",
        exitCode: null,
        startupCleanupFailed: false,
      })
      expect(JSON.stringify(handle.failureDetail?.())).not.toContain(
        "E-SENSITIVE",
      )
      await handle.stop()
    },
  )

  it.each([
    [BOOTSTRAP_FAILED, "BOOTSTRAP_REPORTED_FAILURE"],
    [`${BOOTSTRAP_READY}\n${APPLICATION_STARTED}`, "APPLICATION_REPORTED_EXIT"],
    [BOOTSTRAP_READY, "APPLICATION_START_UNVERIFIED"],
    ["old image without protocol", "RUNSC_EXIT_UNVERIFIED"],
  ] as const)(
    "retains numeric exit and bounded bootstrap evidence: %#",
    async (stderr, expected) => {
      const runner = new FakeProcessRunner()
      runner.crashResult = {
        exitCode: 23,
        timedOut: false,
        stdout: "E-SENSITIVE",
        stderr: stderr + "\nE-SENSITIVE",
      }
      const runtime = new GVisorBackendRuntimeProcess({
        processRunner: runner,
        generatedSecretFilesystem: {
          rootDir: secretRoot,
          create: async () => path.join(secretRoot, "job-backend"),
          remove: async () => {},
        },
      })
      const handle = await runtime.start(
        fakeWorkspace(bundleDir, "127.0.0.1"),
        { ...secretPlan, internalPort: 1 },
        {
          runtimeId: "job-backend",
          values: new Map([
            ["SESSION_SECRET", createOpaqueSecretValue(SECRET_MARKER)],
          ]),
        },
      )
      const error = await handle
        .waitUntilReady(100)
        .catch((caught: unknown) => caught)
      expect(runtimeFailureDetail(error)).toEqual({
        failureStep: expected,
        exitCode: 23,
        startupCleanupFailed: false,
      })
      expect(JSON.stringify(handle.failureDetail?.())).not.toContain(
        "E-SENSITIVE",
      )
      await handle.stop()
    },
  )

  it("keeps TCP timeout distinct when the foreground run has not exited", async () => {
    const runtime = new GVisorBackendRuntimeProcess({
      processRunner: new FakeProcessRunner(),
    })
    const handle = await runtime.start(fakeWorkspace(bundleDir, "127.0.0.1"), {
      ...plan,
      internalPort: 1,
    })
    const error = await handle
      .waitUntilReady(10)
      .catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(BackendRuntimeReadinessTimeoutError)
    expect(runtimeFailureDetail(error)?.failureStep).toBe("TCP_READINESS")
    await handle.stop()
  })

  it("exposes an internal dial target matching the provisioned ingress-only peerIp and the plan's own internalPort", async () => {
    const processRunner = new FakeProcessRunner()
    const runtime = new GVisorBackendRuntimeProcess({
      processRunner,
      resolveDnsConfig: () => ({ source: "/etc/resolv.conf", nameservers: [] }),
    })
    const distinctPeerIp = "10.201.7.2"
    const handle = await runtime.start(
      fakeWorkspace(bundleDir, distinctPeerIp),
      { ...plan, internalPort: 4321 },
    )

    expect(handle.dialTarget).toEqual({ host: distinctPeerIp, port: 4321 })

    await handle.stop()
  })

  it("registers then unregisters the container across the full lifecycle", async () => {
    const processRunner = new FakeProcessRunner()
    const runtime = new GVisorBackendRuntimeProcess({
      processRunner,
      resolveDnsConfig: () => ({ source: "/etc/resolv.conf", nameservers: [] }),
    })
    const workspace = fakeWorkspace(bundleDir, "127.0.0.1")
    const handle = await runtime.start(workspace, {
      ...plan,
      internalPort: port,
    })

    expect(workspace.listContainers()).toHaveLength(1)
    await handle.stop()
    expect(workspace.listContainers()).toHaveLength(0)
  })

  it("throws a distinct error when the process exits before ever becoming ready", async () => {
    const processRunner = new FakeProcessRunner()
    processRunner.crashResult = {
      exitCode: 1,
      timedOut: false,
      stdout: "",
      stderr: "",
    }
    const runtime = new GVisorBackendRuntimeProcess({ processRunner })
    const handle = await runtime.start(fakeWorkspace(bundleDir, "127.0.0.1"), {
      ...plan,
      // Nothing listens here -- the crash must be what fails this, not a
      // readiness timeout racing a port that happens to be reachable.
      internalPort: 1,
    })

    await expect(handle.waitUntilReady(2_000)).rejects.toThrow(
      BackendRuntimeExitedBeforeReadyError,
    )
  })

  it("throws a readiness-timeout error when nothing is listening on the port", async () => {
    const processRunner = new FakeProcessRunner()
    const runtime = new GVisorBackendRuntimeProcess({
      processRunner,
      maxProbeIntervalMs: 50,
    })
    const handle = await runtime.start(fakeWorkspace(bundleDir, "127.0.0.1"), {
      ...plan,
      internalPort: 1, // Reserved; nothing should ever be listening here.
    })

    await expect(handle.waitUntilReady(200)).rejects.toThrow(
      BackendRuntimeReadinessTimeoutError,
    )
    await handle.stop()
  })

  it("waitForExit resolves and cleans up once the process exits on its own", async () => {
    const processRunner = new FakeProcessRunner()
    processRunner.crashResult = {
      exitCode: 137,
      timedOut: false,
      stdout: "",
      stderr: "",
    }
    const runtime = new GVisorBackendRuntimeProcess({ processRunner })
    const workspace = fakeWorkspace(bundleDir, "127.0.0.1")
    const handle = await runtime.start(workspace, {
      ...plan,
      internalPort: port,
    })

    const result = await handle.waitForExit()

    expect(result.exitCode).toBe(137)
    expect(workspace.listContainers()).toHaveLength(0)
    expect(
      processRunner.calls.some((call) => call.args.includes("delete")),
    ).toBe(true)
    // A process that already exited on its own was never sent a kill.
    expect(processRunner.calls.some((call) => call.args.includes("kill"))).toBe(
      false,
    )
  })

  it.each([0, 3, 1])(
    "stop after exit %i does not signal the already deleted container",
    async (exitCode) => {
      const processRunner = new FakeProcessRunner()
      processRunner.crashResult = {
        exitCode,
        timedOut: false,
        stdout: "",
        stderr: "",
      }
      // Real runsc rejects kill after natural/bootstrap-exit cleanup has
      // deleted the container. The old fake accepted this invalid signal.
      processRunner.killResult = {
        exitCode: 1,
        timedOut: false,
        stdout: "",
        stderr: "container does not exist",
      }
      const workspace = fakeWorkspace(bundleDir, "127.0.0.1")
      const runtime = new GVisorBackendRuntimeProcess({ processRunner })
      const handle = await runtime.start(workspace, {
        ...plan,
        internalPort: port,
      })

      await expect(handle.waitForExit()).resolves.toEqual({ exitCode })
      await expect(handle.stop()).resolves.toBeUndefined()
      await expect(handle.stop()).resolves.toBeUndefined()
      expect(workspace.listContainers()).toEqual([])
      expect(
        processRunner.calls.filter((call) => call.args.includes("kill")),
      ).toHaveLength(0)
      expect(
        processRunner.calls.filter((call) => call.args.includes("delete")),
      ).toHaveLength(1)
    },
  )

  it("stop after exit still reports a failed container deletion", async () => {
    const processRunner = new FakeProcessRunner()
    processRunner.crashResult = {
      exitCode: 0,
      timedOut: false,
      stdout: "",
      stderr: "",
    }
    processRunner.deleteResult = {
      exitCode: 1,
      timedOut: false,
      stdout: "",
      stderr: "",
    }
    const workspace = fakeWorkspace(bundleDir, "127.0.0.1")
    const runtime = new GVisorBackendRuntimeProcess({ processRunner })
    const handle = await runtime.start(workspace, {
      ...plan,
      internalPort: port,
    })

    await expect(handle.waitForExit()).rejects.toThrow(
      "container cleanup failed",
    )
    await expect(handle.stop()).rejects.toThrow("container cleanup failed")
    expect(workspace.listContainers()).toHaveLength(1)
    expect(
      processRunner.calls.filter((call) => call.args.includes("delete")),
    ).toHaveLength(1)
  })

  it.each(["immediately before signal", "during pending signal"])(
    "accepts confirmed natural exit %s with successful cleanup",
    async (timing) => {
      const runner = new FakeProcessRunner()
      runner.killResult = {
        exitCode: 1,
        timedOut: false,
        stdout: "",
        stderr: "not found",
      }
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      runner.onKill = async () => {
        entered.resolve()
        if (timing === "immediately before signal") runner.finishRun()
        await release.promise
      }
      const workspace = fakeWorkspace(bundleDir, "127.0.0.1")
      const realFs = databaseCredentialFilesystem()
      const remove = vi.fn((runtimeId: string) => realFs.remove(runtimeId))
      const runtime = new GVisorBackendRuntimeProcess({
        processRunner: runner,
        databaseCredentialFilesystem: {
          rootDir: realFs.rootDir,
          create: (material) => realFs.create(material),
          remove,
        },
      })
      const handle = await runtime.start(
        workspace,
        { ...databasePlan, internalPort: port },
        null,
        databaseCredential(),
      )
      const firstStop = handle.stop()
      const secondStop = handle.stop()
      expect(secondStop).toBe(firstStop)
      await entered.promise
      if (timing === "during pending signal") runner.finishRun()
      // Observe the successful exit and shared delete before releasing kill.
      await expect(handle.waitForExit()).resolves.toEqual({ exitCode: 0 })
      release.resolve()
      await expect(firstStop).resolves.toBeUndefined()
      await expect(handle.waitForExit()).resolves.toEqual({ exitCode: 0 })
      await expect(handle.stop()).resolves.toBeUndefined()
      expect(workspace.listContainers()).toEqual([])
      expect(remove).toHaveBeenCalledTimes(1)
      await expect(readdir(dbCredentialRoot)).resolves.toEqual([])
      expect(
        runner.calls.filter((call) => call.args.includes("kill")),
      ).toHaveLength(1)
      expect(
        runner.calls.filter((call) => call.args.includes("delete")),
      ).toHaveLength(1)
    },
  )

  it.each(["forced deletion", "unconfirmed exit"])(
    "retains signal failure after %s",
    async (mode) => {
      const runner = new FakeProcessRunner()
      runner.killResult = {
        exitCode: 1,
        timedOut: false,
        stdout: "",
        stderr: "",
      }
      if (mode === "forced deletion") runner.onDelete = () => runner.finishRun()
      else
        runner.onKill = async () => {
          runner.finishRun({
            exitCode: null,
            timedOut: false,
            stdout: "",
            stderr: "runner rejected",
          })
          await new Promise<void>((resolve) => setImmediate(resolve))
        }
      const runtime = new GVisorBackendRuntimeProcess({ processRunner: runner })
      const handle = await runtime.start(
        fakeWorkspace(bundleDir, "127.0.0.1"),
        { ...plan, internalPort: port },
      )
      await expect(handle.stop()).rejects.toThrow("stop command failed")
    },
  )

  it.each([
    { deletionFails: true, credentialFails: false },
    { deletionFails: false, credentialFails: true },
    { deletionFails: true, credentialFails: true },
  ])(
    "retains all cleanup failures during natural-exit signal race: %j",
    async ({ deletionFails, credentialFails }) => {
      const runner = new FakeProcessRunner()
      runner.killResult = {
        exitCode: 1,
        timedOut: false,
        stdout: "",
        stderr: "not found",
      }
      if (deletionFails)
        runner.deleteResult = {
          exitCode: 1,
          timedOut: false,
          stdout: "",
          stderr: "",
        }
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      runner.onKill = async () => {
        entered.resolve()
        await release.promise
      }
      const realFs = databaseCredentialFilesystem()
      const remove = vi.fn(async (runtimeId: string) => {
        if (credentialFails) throw new Error("credential removal failed")
        await realFs.remove(runtimeId)
      })
      const runtime = new GVisorBackendRuntimeProcess({
        processRunner: runner,
        databaseCredentialFilesystem: {
          rootDir: realFs.rootDir,
          create: (material) => realFs.create(material),
          remove,
        },
      })
      const workspace = fakeWorkspace(bundleDir, "127.0.0.1")
      const handle = await runtime.start(
        workspace,
        { ...databasePlan, internalPort: port },
        null,
        databaseCredential(),
      )
      const stop = handle.stop().catch((error: unknown) => error)
      await entered.promise
      runner.finishRun()
      const waitError = await handle
        .waitForExit()
        .catch((error: unknown) => error)
      expect(waitError).toBeInstanceOf(Error)
      if (deletionFails && credentialFails) {
        expect(waitError).toBeInstanceOf(AggregateError)
        expect((waitError as AggregateError).errors).toHaveLength(2)
      }
      release.resolve()
      const error = await stop
      expect(error).toBeInstanceOf(AggregateError)
      const messages = (error as AggregateError).errors.map(
        (item: Error) => item.message,
      )
      expect(messages).toContain("Backend runtime stop command failed.")
      if (deletionFails)
        expect(messages).toContain("Backend runtime container cleanup failed.")
      if (credentialFails)
        expect(messages).toContain("Backend runtime credential cleanup failed.")
      if (credentialFails) {
        const credentialError = (error as AggregateError).errors.find(
          (item: Error) => item.message.includes("credential cleanup failed"),
        ) as Error
        expect(credentialError.cause).toEqual(
          new Error("credential removal failed"),
        )
      }
      expect(messages).toHaveLength(
        1 + Number(deletionFails) + Number(credentialFails),
      )
      await expect(handle.stop()).rejects.toBe(error)
      expect(workspace.listContainers()).toHaveLength(Number(deletionFails))
      expect(remove).toHaveBeenCalled()
      expect(
        runner.calls.filter((call) => call.args.includes("delete")),
      ).toHaveLength(1)
    },
  )

  it("stop() is idempotent and only deletes the container once", async () => {
    const processRunner = new FakeProcessRunner()
    const runtime = new GVisorBackendRuntimeProcess({ processRunner })
    const handle = await runtime.start(fakeWorkspace(bundleDir, "127.0.0.1"), {
      ...plan,
      internalPort: port,
    })

    await handle.stop()
    await handle.stop()

    expect(
      processRunner.calls.filter((call) => call.args.includes("delete")),
    ).toHaveLength(1)
  })

  it.each(["none", "M10", "M11", "M12"])(
    "pending signal with all three materials retains independent cleanup failure: %s",
    async (failure) => {
      const runner = new FakeProcessRunner()
      runner.killResult = {
        exitCode: 1,
        timedOut: false,
        stdout: "",
        stderr: "not found",
      }
      const runscRootDir = "/test/pending-signal-runsc"
      const boundary = new PendingSignalProcessRunner(runner, runscRootDir)
      const remove = (label: string) => {
        const operation = vi.fn<(runtimeId: string) => Promise<void>>()
        return label === failure
          ? operation.mockRejectedValue(new Error(`${label} cleanup failed`))
          : operation.mockResolvedValue(undefined)
      }
      const removeSecret = remove("M10")
      const removeDatabase = remove("M11")
      const removeUser = remove("M12")
      const userRoot = path.join(
        os.tmpdir(),
        `${path.basename(bundleDir)}-user`,
      )
      const runtime = new GVisorBackendRuntimeProcess({
        runscRootDir,
        processRunner: boundary,
        generatedSecretFilesystem: {
          rootDir: secretRoot,
          create: async () => path.join(secretRoot, "job-backend"),
          remove: removeSecret,
        },
        databaseCredentialFilesystem: {
          rootDir: dbCredentialRoot,
          create: async () =>
            path.join(dbCredentialRoot, "job-backend", "database-url"),
          remove: removeDatabase,
        },
        userEnvironmentFilesystem: {
          rootDir: userRoot,
          create: async () => path.join(userRoot, "job-backend", "user-env"),
          remove: removeUser,
        },
      })
      const workspace = fakeWorkspace(bundleDir, "127.0.0.1")
      const handle = await runtime.start(
        workspace,
        {
          ...databaseAndSecretPlan,
          internalPort: port,
          userEnvironmentNames: ["APP_GREETING"],
        },
        {
          runtimeId: "job-backend",
          values: new Map([
            ["SESSION_SECRET", createOpaqueSecretValue(SECRET_MARKER)],
          ]),
        },
        databaseCredential(),
        {
          runtimeId: "job-backend",
          values: new Map([
            ["APP_GREETING", createOpaqueSecretValue("portable-test-value")],
          ]),
        },
      )
      boundary.arm(workspace.listContainers()[0]!)
      const stopped = handle.stop().then(
        () => null,
        (error: unknown) => error,
      )
      try {
        await boundary.waitUntilPending()
        expect(boundary.delegated).toBe(false)
        runner.finishRun()
        const exited = await handle.waitForExit().then(
          () => true,
          () => false,
        )
        expect(exited).toBe(failure === "none")
        expect(boundary.pending).toBe(true)
      } finally {
        boundary.release()
        await stopped
      }
      const error = await stopped
      if (failure === "none") expect(error).toBeNull()
      else {
        expect(error).toBeInstanceOf(AggregateError)
        expect((error as AggregateError).errors).toHaveLength(2)
        expect((error as AggregateError).errors[0].message).toContain(
          "stop command failed",
        )
        expect((error as AggregateError).errors[1].message).toContain(
          "credential cleanup failed",
        )
      }
      for (const operation of [removeSecret, removeDatabase, removeUser]) {
        expect(operation).toHaveBeenCalledWith("job-backend")
      }
      for (const [label, operation] of [
        ["M10", removeSecret],
        ["M11", removeDatabase],
        ["M12", removeUser],
      ] as const) {
        if (label !== failure) expect(operation).toHaveBeenCalledTimes(1)
      }
      expect(boundary.signalResult?.exitCode).toBe(1)
      expect(workspace.listContainers()).toEqual([])
      expect(
        runner.calls.filter((call) => call.args.includes("delete")),
      ).toHaveLength(1)
    },
  )

  it("stop() sends SIGTERM, not SIGKILL, so the trusted secret bootstrap can forward it", async () => {
    const processRunner = new FakeProcessRunner()
    const runtime = new GVisorBackendRuntimeProcess({ processRunner })
    const handle = await runtime.start(fakeWorkspace(bundleDir, "127.0.0.1"), {
      ...plan,
      internalPort: port,
    })

    await handle.stop()

    const killCall = processRunner.calls.find((call) =>
      call.args.includes("kill"),
    )
    expect(killCall?.args).toContain("SIGTERM")
    expect(killCall?.args).not.toContain("SIGKILL")
  })

  describe("stop() grace period (deterministic fake timers)", () => {
    // start() uses real sockets, so timers are faked only after it returned and
    // are always restored, even when an assertion fails.
    afterEach(() => {
      vi.clearAllTimers()
      vi.useRealTimers()
    })

    const started = async (
      processRunner: FakeProcessRunner,
      stopGraceMs: number,
    ) => {
      const runtime = new GVisorBackendRuntimeProcess({
        processRunner,
        stopGraceMs,
      })
      return runtime.start(fakeWorkspace(bundleDir, "127.0.0.1"), {
        ...plan,
        internalPort: port,
      })
    }
    const deletes = (processRunner: FakeProcessRunner) =>
      processRunner.calls.filter((call) => call.args.includes("delete")).length
    const kills = (processRunner: FakeProcessRunner) =>
      processRunner.calls.filter((call) => call.args.includes("kill")).length

    it("does not wait the full grace period once the process exits promptly", async () => {
      const processRunner = new FakeProcessRunner()
      const handle = await started(processRunner, 5_000)
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

      // No timer is ever advanced: if stop() waited for the grace period it
      // would never settle (the test would time out instead of passing).
      await handle.stop()

      expect(kills(processRunner)).toBe(1)
      expect(deletes(processRunner)).toBe(1)
    })

    it("force-deletes a process that never exits only after the grace period, not before", async () => {
      const processRunner = new FakeProcessRunner()
      processRunner.killResolvesRun = false
      const handle = await started(processRunner, 20)
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

      let settled = false
      const stopping = handle.stop().finally(() => {
        settled = true
      })
      // Let stop() reach its grace wait: SIGTERM sent, exactly one timer armed.
      await vi.advanceTimersByTimeAsync(0)
      expect(kills(processRunner)).toBe(1)
      expect(vi.getTimerCount()).toBe(1)

      await vi.advanceTimersByTimeAsync(19)
      expect(deletes(processRunner)).toBe(0)
      expect(settled).toBe(false)

      await vi.advanceTimersByTimeAsync(1)
      await stopping
      expect(deletes(processRunner)).toBe(1)
      expect(settled).toBe(true)
    })

    it("restores real timers after the grace tests (no leaked fake clock)", () => {
      expect(vi.isFakeTimers()).toBe(false)
    })
  })

  it.each([
    {
      label: "returns non-zero",
      configure: (runner: FakeProcessRunner) => {
        runner.killResult = {
          exitCode: 1,
          timedOut: false,
          stdout: "",
          stderr: "",
        }
      },
    },
    {
      label: "times out",
      configure: (runner: FakeProcessRunner) => {
        runner.killResult = {
          exitCode: null,
          timedOut: true,
          stdout: "",
          stderr: "",
        }
      },
    },
    {
      label: "throws",
      configure: (runner: FakeProcessRunner) => {
        runner.killThrows = true
      },
    },
  ])(
    "fails stop when runsc kill $label but still force-deletes",
    async ({ configure }) => {
      const processRunner = new FakeProcessRunner()
      configure(processRunner)
      const runtime = new GVisorBackendRuntimeProcess({ processRunner })
      const workspace = fakeWorkspace(bundleDir, "127.0.0.1")
      const handle = await runtime.start(workspace, {
        ...plan,
        internalPort: port,
      })

      await expect(handle.stop()).rejects.toThrow(
        "Backend runtime stop command failed",
      )
      expect(
        processRunner.calls.some((call) => call.args.includes("delete")),
      ).toBe(true)
      expect(workspace.listContainers()).toEqual([])

      await expect(handle.stop()).rejects.toThrow(
        "Backend runtime stop command failed",
      )
      expect(
        processRunner.calls.filter((call) => call.args.includes("kill")),
      ).toHaveLength(1)
      expect(
        processRunner.calls.filter((call) => call.args.includes("delete")),
      ).toHaveLength(1)
    },
  )

  it("writes an OCI spec that runs the absolute sandbox node binary directly with only the platform env allowlist, never a shell or npm start", async () => {
    const processRunner = new FakeProcessRunner()
    const runtime = new GVisorBackendRuntimeProcess({ processRunner })
    const handle = await runtime.start(fakeWorkspace(bundleDir, "127.0.0.1"), {
      ...plan,
      internalPort: port,
    })
    await handle.stop()

    const config = JSON.parse(
      await readFile(path.join(bundleDir, "config.json"), "utf8"),
    )
    // Exactly ["/usr/local/bin/node", <entrypoint>]: no shell wrapper (a
    // shell would appear as "/bin/sh", "-c", ...), no "npm"/"npm start".
    expect(config.process.args).toEqual([
      "/usr/local/bin/node",
      "src/server.js",
    ])
    expect(config.process.args[0]).not.toMatch(/sh$/)
    expect(config.process.args).not.toContain("npm")
    // Exactly PORT/HOST/NODE_ENV -- no PATH, so a bare command name could
    // never resolve via executable-name lookup even if this regressed.
    expect(config.process.env).toEqual([
      "PORT=3000",
      "HOST=0.0.0.0",
      "NODE_ENV=production",
    ])
    expect(
      (config.process.env as string[]).some((entry) =>
        entry.startsWith("PATH="),
      ),
    ).toBe(false)
    expect(config.process.cwd).toBe("/workspace/backend")
    expect(
      config.mounts.filter((mount: { destination: string }) =>
        mount.destination.startsWith("/run/secrets"),
      ),
    ).toEqual([])
    expect(config.process.user).toEqual({ uid: 65534, gid: 65534 })
    expect(config.linux.namespaces).toContainEqual({
      type: "network",
      path: "/var/run/netns/fake-ingress",
    })
  })

  it("injects through one read-only mount and trusted bootstrap without serializing the secret", async () => {
    const processRunner = new FakeProcessRunner()
    const generatedSecretFilesystem = new TmpfsGeneratedSecretFilesystem({
      rootDir: secretRoot,
      verifyMemoryBackedRoot: async () => undefined,
      setOwnership: async () => undefined,
    })
    const runtime = new GVisorBackendRuntimeProcess({
      processRunner,
      generatedSecretFilesystem,
    })
    const secrets: GeneratedSecretMaterial = {
      runtimeId: "job-backend",
      values: new Map([
        ["SESSION_SECRET", createOpaqueSecretValue(SECRET_MARKER)],
      ]),
    }
    const handle = await runtime.start(
      fakeWorkspace(bundleDir, "127.0.0.1"),
      { ...secretPlan, internalPort: port },
      secrets,
    )
    const serialized = await readFile(
      path.join(bundleDir, "config.json"),
      "utf8",
    )
    const config = JSON.parse(serialized)

    expect(serialized).not.toContain(SECRET_MARKER)
    expect(config.process.env).toEqual([
      "PORT=3000",
      "HOST=0.0.0.0",
      "NODE_ENV=production",
    ])
    expect(config.process.args).toEqual([
      "/usr/local/bin/node",
      "/opt/peephole/secret-bootstrap.mjs",
      "src/server.js",
    ])
    expect(config.process.args).not.toContain(SECRET_MARKER)
    // M11-C3 narrows the M10 mount from a directory bind onto `/run/secrets`
    // itself to an individual file bind onto the fixed `/run/secrets/env`
    // placeholder baked into the base rootfs -- see ociConfig.ts and
    // build-base-rootfs.sh. The sandbox-visible file/content is unchanged.
    const secretMounts = config.mounts.filter(
      (mount: { destination: string }) =>
        mount.destination === "/run/secrets/env",
    )
    expect(secretMounts).toEqual([
      {
        destination: "/run/secrets/env",
        type: "bind",
        source: path.join(secretRoot, "job-backend", "env"),
        options: ["bind", "ro", "nosuid", "nodev", "noexec"],
      },
    ])
    expect(
      config.mounts.filter(
        (mount: { destination: string }) =>
          mount.destination === "/run/secrets/database-url",
      ),
    ).toEqual([])

    await handle.stop()
    await expect(readdir(secretRoot)).resolves.toEqual([])
  })

  it("fails closed when a non-empty plan is started without secret material", async () => {
    const processRunner = new FakeProcessRunner()
    const runtime = new GVisorBackendRuntimeProcess({ processRunner })

    await expect(
      runtime.start(
        fakeWorkspace(bundleDir, "127.0.0.1"),
        { ...secretPlan, internalPort: port },
        null,
      ),
    ).rejects.toThrow(/does not match/)
    expect(processRunner.calls).toEqual([])
  })

  it("fails closed when secret material does not exactly match the plan names", async () => {
    const processRunner = new FakeProcessRunner()
    const runtime = new GVisorBackendRuntimeProcess({ processRunner })

    await expect(
      runtime.start(
        fakeWorkspace(bundleDir, "127.0.0.1"),
        { ...secretPlan, internalPort: port },
        {
          runtimeId: "job-backend",
          values: new Map([
            ["JWT_SECRET", createOpaqueSecretValue(SECRET_MARKER)],
          ]),
        },
      ),
    ).rejects.toThrow(/does not match/)
    expect(processRunner.calls).toEqual([])
  })

  it("fails closed when an empty plan receives secret material", async () => {
    const processRunner = new FakeProcessRunner()
    const runtime = new GVisorBackendRuntimeProcess({ processRunner })

    await expect(
      runtime.start(
        fakeWorkspace(bundleDir, "127.0.0.1"),
        { ...plan, internalPort: port },
        {
          runtimeId: "job-backend",
          values: new Map([
            ["SESSION_SECRET", createOpaqueSecretValue(SECRET_MARKER)],
          ]),
        },
      ),
    ).rejects.toThrow(/does not match/)
    expect(processRunner.calls).toEqual([])
  })

  it("cleans secret material when OCI bundle creation fails", async () => {
    const processRunner = new FakeProcessRunner()
    const generatedSecretFilesystem = new TmpfsGeneratedSecretFilesystem({
      rootDir: secretRoot,
      verifyMemoryBackedRoot: async () => undefined,
      setOwnership: async () => undefined,
    })
    const runtime = new GVisorBackendRuntimeProcess({
      processRunner,
      generatedSecretFilesystem,
    })
    const secrets: GeneratedSecretMaterial = {
      runtimeId: "job-backend",
      values: new Map([
        ["SESSION_SECRET", createOpaqueSecretValue(SECRET_MARKER)],
      ]),
    }

    await expect(
      runtime.start(
        fakeWorkspace(path.join(bundleDir, "missing"), "127.0.0.1"),
        { ...secretPlan, internalPort: port },
        secrets,
      ),
    ).rejects.toThrow()
    await expect(readdir(secretRoot)).resolves.toEqual([])
  })

  it("rejects mismatched runtime material without deleting another runtime's directory", async () => {
    const processRunner = new FakeProcessRunner()
    const generatedSecretFilesystem = new TmpfsGeneratedSecretFilesystem({
      rootDir: secretRoot,
      verifyMemoryBackedRoot: async () => undefined,
      setOwnership: async () => undefined,
    })
    const otherMaterial: GeneratedSecretMaterial = {
      runtimeId: "other-runtime",
      values: new Map([
        ["SESSION_SECRET", createOpaqueSecretValue(SECRET_MARKER)],
      ]),
    }
    await generatedSecretFilesystem.create(otherMaterial)
    const runtime = new GVisorBackendRuntimeProcess({
      processRunner,
      generatedSecretFilesystem,
    })

    await expect(
      runtime.start(
        fakeWorkspace(bundleDir, "127.0.0.1"),
        { ...secretPlan, internalPort: port },
        otherMaterial,
      ),
    ).rejects.toThrow(/does not match/)
    await expect(readdir(secretRoot)).resolves.toEqual(["other-runtime"])
  })

  it("does not log captured backend output containing a planted marker", async () => {
    const processRunner = new FakeProcessRunner()
    processRunner.crashResult = {
      exitCode: 1,
      timedOut: false,
      stdout: SECRET_MARKER,
      stderr: SECRET_MARKER,
    }
    const generatedSecretFilesystem = new TmpfsGeneratedSecretFilesystem({
      rootDir: secretRoot,
      verifyMemoryBackedRoot: async () => undefined,
      setOwnership: async () => undefined,
    })
    const runtime = new GVisorBackendRuntimeProcess({
      processRunner,
      generatedSecretFilesystem,
    })
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined)
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined)
    const handle = await runtime.start(
      fakeWorkspace(bundleDir, "127.0.0.1"),
      { ...secretPlan, internalPort: port },
      {
        runtimeId: "job-backend",
        values: new Map([
          ["SESSION_SECRET", createOpaqueSecretValue(SECRET_MARKER)],
        ]),
      },
    )

    await expect(handle.waitForExit()).resolves.toEqual({ exitCode: 1 })
    await expect(readdir(secretRoot)).resolves.toEqual([])
    expect(log).not.toHaveBeenCalled()
    expect(error).not.toHaveBeenCalled()
    log.mockRestore()
    error.mockRestore()
  })

  it('rejects a plan whose start command is not the logical "node" command', async () => {
    // start.command is typed as the literal "node" and is independently
    // validated far upstream by validateBackendRuntimePlan; this proves the
    // runtime's own narrow defense-in-depth check, guarding the translation
    // to the absolute sandbox binary, never silently passes an unexpected
    // command straight into the OCI spec if that upstream guarantee is ever
    // bypassed (e.g. a plan reconstructed from untrusted storage).
    const processRunner = new FakeProcessRunner()
    const runtime = new GVisorBackendRuntimeProcess({ processRunner })
    const tamperedPlan: BackendRuntimePlan = {
      ...plan,
      internalPort: port,
      start: { command: "sh", args: ["src/server.js"] } as unknown as {
        command: "node"
        args: [string]
      },
    }

    await expect(
      runtime.start(fakeWorkspace(bundleDir, "127.0.0.1"), tamperedPlan),
    ).rejects.toThrow('Backend runtime plan start command must be "node".')
  })

  describe("temporary-database credential delivery (M11-C3)", () => {
    it("injects the database credential through one read-only mount and the trusted bootstrap, without serializing the URL", async () => {
      const processRunner = new FakeProcessRunner()
      const runtime = new GVisorBackendRuntimeProcess({
        processRunner,
        databaseCredentialFilesystem: databaseCredentialFilesystem(),
      })
      const credential = databaseCredential()
      const handle = await runtime.start(
        fakeWorkspace(bundleDir, "127.0.0.1"),
        { ...databasePlan, internalPort: port },
        null,
        credential,
      )
      const serialized = await readFile(
        path.join(bundleDir, "config.json"),
        "utf8",
      )
      const config = JSON.parse(serialized)

      expect(serialized).not.toContain(DATABASE_URL_MARKER)
      expect(config.process.env).toEqual([
        "PORT=3000",
        "HOST=0.0.0.0",
        "NODE_ENV=production",
      ])
      expect(config.process.args).toEqual([
        "/usr/local/bin/node",
        "/opt/peephole/secret-bootstrap.mjs",
        "src/server.js",
      ])
      expect(config.process.args).not.toContain(DATABASE_URL_MARKER)
      const databaseMounts = config.mounts.filter(
        (mount: { destination: string }) =>
          mount.destination === "/run/secrets/database-url",
      )
      expect(databaseMounts).toEqual([
        {
          destination: "/run/secrets/database-url",
          type: "bind",
          source: path.join(
            dbCredentialRoot,
            "job-backend",
            DATABASE_CREDENTIAL_FILE_NAME,
          ),
          options: ["bind", "ro", "nosuid", "nodev", "noexec"],
        },
      ])
      expect(
        config.mounts.filter(
          (mount: { destination: string }) =>
            mount.destination === "/run/secrets/env",
        ),
      ).toEqual([])

      await handle.stop()
      await expect(readdir(dbCredentialRoot)).resolves.toEqual([])
    })

    it("mounts both generated secrets and the database credential simultaneously, using the bootstrap exactly once", async () => {
      const processRunner = new FakeProcessRunner()
      const generatedSecretFilesystem = new TmpfsGeneratedSecretFilesystem({
        rootDir: secretRoot,
        verifyMemoryBackedRoot: async () => undefined,
        setOwnership: async () => undefined,
      })
      const runtime = new GVisorBackendRuntimeProcess({
        processRunner,
        generatedSecretFilesystem,
        databaseCredentialFilesystem: databaseCredentialFilesystem(),
      })
      const secrets: GeneratedSecretMaterial = {
        runtimeId: "job-backend",
        values: new Map([
          ["SESSION_SECRET", createOpaqueSecretValue(SECRET_MARKER)],
        ]),
      }
      const credential = databaseCredential()
      const handle = await runtime.start(
        fakeWorkspace(bundleDir, "127.0.0.1"),
        { ...databaseAndSecretPlan, internalPort: port },
        secrets,
        credential,
      )
      const config = JSON.parse(
        await readFile(path.join(bundleDir, "config.json"), "utf8"),
      )

      expect(config.process.args).toEqual([
        "/usr/local/bin/node",
        "/opt/peephole/secret-bootstrap.mjs",
        "src/server.js",
      ])
      expect(
        (config.process.args as string[]).filter(
          (value) => value === "/opt/peephole/secret-bootstrap.mjs",
        ),
      ).toHaveLength(1)
      expect(
        config.mounts.filter(
          (mount: { destination: string }) =>
            mount.destination === "/run/secrets/env",
        ),
      ).toEqual([
        {
          destination: "/run/secrets/env",
          type: "bind",
          source: path.join(secretRoot, "job-backend", "env"),
          options: ["bind", "ro", "nosuid", "nodev", "noexec"],
        },
      ])
      expect(
        config.mounts.filter(
          (mount: { destination: string }) =>
            mount.destination === "/run/secrets/database-url",
        ),
      ).toEqual([
        {
          destination: "/run/secrets/database-url",
          type: "bind",
          source: path.join(
            dbCredentialRoot,
            "job-backend",
            DATABASE_CREDENTIAL_FILE_NAME,
          ),
          options: ["bind", "ro", "nosuid", "nodev", "noexec"],
        },
      ])

      await handle.stop()
      await expect(readdir(secretRoot)).resolves.toEqual([])
      await expect(readdir(dbCredentialRoot)).resolves.toEqual([])
    })

    it("fails closed when database credential material is supplied for a non-database plan", async () => {
      const processRunner = new FakeProcessRunner()
      const runtime = new GVisorBackendRuntimeProcess({
        processRunner,
        databaseCredentialFilesystem: databaseCredentialFilesystem(),
      })

      await expect(
        runtime.start(
          fakeWorkspace(bundleDir, "127.0.0.1"),
          { ...plan, internalPort: port },
          null,
          databaseCredential(),
        ),
      ).rejects.toThrow(/does not match/)
      expect(processRunner.calls).toEqual([])
      await expect(readdir(dbCredentialRoot)).resolves.toEqual([])
    })

    it("fails closed when a database-requiring plan is started without database credential material", async () => {
      const processRunner = new FakeProcessRunner()
      const runtime = new GVisorBackendRuntimeProcess({
        processRunner,
        databaseCredentialFilesystem: databaseCredentialFilesystem(),
      })

      await expect(
        runtime.start(fakeWorkspace(bundleDir, "127.0.0.1"), {
          ...databasePlan,
          internalPort: port,
        }),
      ).rejects.toThrow(/does not match/)
      expect(processRunner.calls).toEqual([])
    })

    it("fails closed on a runtime-id mismatch between the workspace and the database credential", async () => {
      const processRunner = new FakeProcessRunner()
      const runtime = new GVisorBackendRuntimeProcess({
        processRunner,
        databaseCredentialFilesystem: databaseCredentialFilesystem(),
      })

      await expect(
        runtime.start(
          fakeWorkspace(bundleDir, "127.0.0.1"),
          { ...databasePlan, internalPort: port },
          null,
          databaseCredential("some-other-runtime"),
        ),
      ).rejects.toThrow(/does not match/)
      expect(processRunner.calls).toEqual([])
    })

    it("fails closed if the plan's database requirement name is ever anything other than DATABASE_URL", async () => {
      const runtime = new GVisorBackendRuntimeProcess({
        processRunner: new FakeProcessRunner(),
        databaseCredentialFilesystem: databaseCredentialFilesystem(),
      })
      const tamperedPlan: BackendRuntimePlan = {
        ...databasePlan,
        internalPort: port,
        databaseRequirement: { name: "POSTGRES_URL" } as unknown as {
          name: "DATABASE_URL"
        },
      }

      await expect(
        runtime.start(
          fakeWorkspace(bundleDir, "127.0.0.1"),
          tamperedPlan,
          null,
          databaseCredential(),
        ),
      ).rejects.toThrow(/does not match/)
    })

    it("fails closed when database credential material is supplied but no database credential filesystem is configured", async () => {
      const runtime = new GVisorBackendRuntimeProcess({
        processRunner: new FakeProcessRunner(),
      })

      await expect(
        runtime.start(
          fakeWorkspace(bundleDir, "127.0.0.1"),
          { ...databasePlan, internalPort: port },
          null,
          databaseCredential(),
        ),
      ).rejects.toThrow(/unavailable for this runtime/)
    })

    it("requests the database-capable ingress-only namespace only when database credential material is present", async () => {
      const processRunner = new FakeProcessRunner()
      const requests: Array<{ temporaryDatabaseAccess?: boolean } | undefined> =
        []
      const runtime = new GVisorBackendRuntimeProcess({
        processRunner,
        databaseCredentialFilesystem: databaseCredentialFilesystem(),
      })
      const workspace = fakeWorkspace(bundleDir, "127.0.0.1", {
        ensureIngressOnlyNetworkNamespace: async (options) => {
          requests.push(options)
          return { path: "/var/run/netns/fake-ingress", peerIp: "127.0.0.1" }
        },
      })

      const handle = await runtime.start(
        workspace,
        { ...databasePlan, internalPort: port },
        null,
        databaseCredential(),
      )
      await handle.stop()

      expect(requests).toEqual([{ temporaryDatabaseAccess: true }])
    })

    it("cleans the database credential file when network namespace acquisition fails after it was created", async () => {
      const processRunner = new FakeProcessRunner()
      const runtime = new GVisorBackendRuntimeProcess({
        processRunner,
        databaseCredentialFilesystem: databaseCredentialFilesystem(),
      })
      const workspace = fakeWorkspace(bundleDir, "127.0.0.1", {
        ensureIngressOnlyNetworkNamespace: async () => {
          throw new Error("simulated network namespace failure")
        },
      })

      await expect(
        runtime.start(
          workspace,
          { ...databasePlan, internalPort: port },
          null,
          databaseCredential(),
        ),
      ).rejects.toThrow()
      await expect(readdir(dbCredentialRoot)).resolves.toEqual([])
    })

    it("cleans the database credential file when OCI bundle construction/write fails", async () => {
      const processRunner = new FakeProcessRunner()
      const runtime = new GVisorBackendRuntimeProcess({
        processRunner,
        databaseCredentialFilesystem: databaseCredentialFilesystem(),
      })

      await expect(
        runtime.start(
          fakeWorkspace(path.join(bundleDir, "missing"), "127.0.0.1"),
          { ...databasePlan, internalPort: port },
          null,
          databaseCredential(),
        ),
      ).rejects.toThrow()
      await expect(readdir(dbCredentialRoot)).resolves.toEqual([])
    })

    it("cleans the database credential file after a runsc start/container failure surfaces through waitForExit", async () => {
      const processRunner = new FakeProcessRunner()
      processRunner.crashResult = {
        exitCode: 1,
        timedOut: false,
        stdout: "",
        stderr: "",
      }
      const runtime = new GVisorBackendRuntimeProcess({
        processRunner,
        databaseCredentialFilesystem: databaseCredentialFilesystem(),
      })
      const handle = await runtime.start(
        fakeWorkspace(bundleDir, "127.0.0.1"),
        { ...databasePlan, internalPort: port },
        null,
        databaseCredential(),
      )

      await expect(handle.waitForExit()).resolves.toEqual({ exitCode: 1 })
      await expect(readdir(dbCredentialRoot)).resolves.toEqual([])
    })

    it("removes the database credential file on stop()", async () => {
      const processRunner = new FakeProcessRunner()
      const runtime = new GVisorBackendRuntimeProcess({
        processRunner,
        databaseCredentialFilesystem: databaseCredentialFilesystem(),
      })
      const handle = await runtime.start(
        fakeWorkspace(bundleDir, "127.0.0.1"),
        { ...databasePlan, internalPort: port },
        null,
        databaseCredential(),
      )
      await expect(readdir(dbCredentialRoot)).resolves.toEqual(["job-backend"])

      await handle.stop()

      await expect(readdir(dbCredentialRoot)).resolves.toEqual([])
    })

    it("combines independent generated-secret and database-credential cleanup failures into one AggregateError", async () => {
      const processRunner = new FakeProcessRunner()
      const realSecretFs = new TmpfsGeneratedSecretFilesystem({
        rootDir: secretRoot,
        verifyMemoryBackedRoot: async () => undefined,
        setOwnership: async () => undefined,
      })
      const realDbFs = databaseCredentialFilesystem()
      const failingSecretFs = {
        rootDir: realSecretFs.rootDir,
        create: (m: GeneratedSecretMaterial) => realSecretFs.create(m),
        remove: async () => {
          throw new Error("simulated secret cleanup failure")
        },
      }
      const failingDbFs = {
        rootDir: realDbFs.rootDir,
        create: (m: TemporaryDatabaseRuntimeCredentialMaterial) =>
          realDbFs.create(m),
        remove: async () => {
          throw new Error("simulated database credential cleanup failure")
        },
      }
      const runtime = new GVisorBackendRuntimeProcess({
        processRunner,
        generatedSecretFilesystem: failingSecretFs,
        databaseCredentialFilesystem: failingDbFs,
      })
      const secrets: GeneratedSecretMaterial = {
        runtimeId: "job-backend",
        values: new Map([
          ["SESSION_SECRET", createOpaqueSecretValue(SECRET_MARKER)],
        ]),
      }
      const workspace = fakeWorkspace(bundleDir, "127.0.0.1", {
        ensureIngressOnlyNetworkNamespace: async () => {
          throw new Error("simulated network namespace failure")
        },
      })

      const error: unknown = await runtime
        .start(
          workspace,
          { ...databaseAndSecretPlan, internalPort: port },
          secrets,
          databaseCredential(),
        )
        .catch((caught: unknown) => caught)

      expect(error).toBeInstanceOf(AggregateError)
      const outer = error as AggregateError
      expect(outer.errors).toHaveLength(2)
      // outer.errors[0] is the original namespace failure; [1] is whatever
      // cleanupCredentials() threw -- itself an AggregateError combining the
      // two independent, always-both-attempted credential cleanup failures.
      expect(outer.errors[1]).toBeInstanceOf(AggregateError)
      expect((outer.errors[1] as AggregateError).errors).toHaveLength(2)
      expect(runtimeFailureDetail(error)).toEqual({
        failureStep: "NAMESPACE_NETWORK",
        exitCode: null,
        startupCleanupFailed: true,
      })
    })
  })

  describe("credential filesystem root separation (M11-C3 review correction)", () => {
    // Both roots are independently injectable test/config seams -- neither
    // filesystem instance can know the other's actual configured root on its
    // own. The constructor is the lowest trusted boundary that owns both, so
    // it must fail closed here, before any credential is ever created, if
    // the two configured roots overlap. `create`/`remove` are never invoked
    // by these tests; only the constructor's own root check runs.
    function fakeGeneratedSecretFilesystem(rootDir: string) {
      return {
        rootDir,
        create: async () => rootDir,
        remove: async () => undefined,
      }
    }
    function fakeDatabaseCredentialFilesystem(rootDir: string) {
      return {
        rootDir,
        create: async () => path.join(rootDir, DATABASE_CREDENTIAL_FILE_NAME),
        remove: async () => undefined,
      }
    }

    it("rejects identical roots", () => {
      expect(
        () =>
          new GVisorBackendRuntimeProcess({
            generatedSecretFilesystem: fakeGeneratedSecretFilesystem(
              "/run/peephole/shared",
            ),
            databaseCredentialFilesystem: fakeDatabaseCredentialFilesystem(
              "/run/peephole/shared",
            ),
          }),
      ).toThrow(/must be disjoint/)
    })

    it("rejects the database credential root nested inside the generated-secret root", () => {
      expect(
        () =>
          new GVisorBackendRuntimeProcess({
            generatedSecretFilesystem: fakeGeneratedSecretFilesystem(
              "/run/peephole/secrets",
            ),
            databaseCredentialFilesystem: fakeDatabaseCredentialFilesystem(
              "/run/peephole/secrets/nested",
            ),
          }),
      ).toThrow(/must be disjoint/)
    })

    it("rejects the generated-secret root nested inside the database credential root", () => {
      expect(
        () =>
          new GVisorBackendRuntimeProcess({
            generatedSecretFilesystem: fakeGeneratedSecretFilesystem(
              "/run/peephole/db-credentials/nested",
            ),
            databaseCredentialFilesystem: fakeDatabaseCredentialFilesystem(
              "/run/peephole/db-credentials",
            ),
          }),
      ).toThrow(/must be disjoint/)
    })

    it("accepts disjoint roots", () => {
      expect(
        () =>
          new GVisorBackendRuntimeProcess({
            generatedSecretFilesystem: fakeGeneratedSecretFilesystem(
              "/run/peephole/secrets",
            ),
            databaseCredentialFilesystem: fakeDatabaseCredentialFilesystem(
              "/run/peephole/db-credentials",
            ),
          }),
      ).not.toThrow()
    })

    it("does not require both filesystems to be configured", () => {
      expect(
        () =>
          new GVisorBackendRuntimeProcess({
            databaseCredentialFilesystem: fakeDatabaseCredentialFilesystem(
              "/run/peephole/db-credentials",
            ),
          }),
      ).not.toThrow()
      expect(
        () =>
          new GVisorBackendRuntimeProcess({
            generatedSecretFilesystem: fakeGeneratedSecretFilesystem(
              "/run/peephole/secrets",
            ),
          }),
      ).not.toThrow()
    })
  })
})
