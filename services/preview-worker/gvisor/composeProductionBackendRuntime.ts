import type { BackendRuntimeControlPlane } from "../../backend-runtime-api/controlPlane"
import { BackendRuntimeSupervisor } from "../../backend-runtime-worker/backendRuntimeSupervisor"
import type { LiveBackendRuntimeRouteRegistry } from "../../backend-runtime-worker/liveRuntimeRegistry"
import type { BackendRuntimeSecretBroker } from "../../backend-runtime-worker/secretBroker"
import type { TemporaryDatabaseLifecycleProvisioner } from "../../backend-runtime-worker/backendRuntimeSupervisor"
import { ArchiveByteStore } from "../local/archiveByteStore"
import { ExtractionState } from "../local/extractionState"
import { GitHubCommitArchiveFetcher } from "../local/githubCommitArchiveFetcher"
import type { resolveDnsConfig } from "./dnsConfig"
import { GVisorBackendRuntimeProcess } from "./backendRuntimeProcess"
import type { GeneratedSecretFilesystem } from "./generatedSecretFilesystem"
import type { DatabaseCredentialFilesystem } from "./databaseCredentialFilesystem"
import type { UserEnvironmentFilesystem } from "./userEnvironmentFilesystem"
import type { UserEnvironmentSource } from "../../user-environment/userEnvironmentBroker"
import {
  GVisorSandboxProvisioner,
  type GVisorSandboxProvisionerOptions,
  type SandboxAdmissionObserver,
} from "./gvisorSandboxProvisioner"
import type { VethNatNetworkProvisioner } from "./networkNamespace"
import type { ProcessRunner } from "./processRunner"
import { RunscCommandRunner } from "./runscCommandRunner"
import type { SandboxDiskManager } from "./sandboxDisk"

export interface ComposeProductionBackendRuntimeOptions {
  /** Same trusted, read-only Node + npm rootfs tree the static pipeline
   * uses -- see composeProductionWorker.ts. */
  baseRootfsImage: string
  bundlesRootDir?: string
  runscBinaryPath?: string
  runscRootDir?: string
  processRunner?: ProcessRunner
  codeloadBaseUrl?: string
  networkProvisioner?: VethNatNetworkProvisioner
  resolveDnsConfig?: typeof resolveDnsConfig
  diskManager?: SandboxDiskManager
  /** Metrics port for sandbox admission; absent when metrics are off. */
  sandboxAdmissionObserver?: SandboxAdmissionObserver
  /** Portable-test seam; production copies the base rootfs with `cp -a`. */
  rootfsCopier?: GVisorSandboxProvisionerOptions["rootfsCopier"]
  installTimeoutMs?: number
  readinessTimeoutMs?: number
  /** Hard OS-process backstop, independent of and longer than the control
   * plane's own runtime TTL -- see GVisorBackendRuntimeProcess's doc
   * comment. */
  maxRuntimeMs?: number
  /** Explicit process-local ownership dependencies. This composition never
   * constructs hidden broker/filesystem fallbacks. */
  secretBroker: BackendRuntimeSecretBroker
  generatedSecretFilesystem: GeneratedSecretFilesystem
  /** C4 activation seam. Both dependencies must be supplied together; the
   * production server supplies both only when PEEPHOLE_TEMPORARY_DATABASES=1
   * and neither otherwise. */
  temporaryDatabaseProvisioner?: TemporaryDatabaseLifecycleProvisioner
  databaseCredentialFilesystem?: DatabaseCredentialFilesystem
  /** M12 activation seam: both or neither, supplied only when
   * PEEPHOLE_USER_ENVIRONMENT=1. The source must be the same broker
   * instance full-stack admission registers into. */
  userEnvironmentSource?: UserEnvironmentSource
  userEnvironmentFilesystem?: UserEnvironmentFilesystem
  /** Process-local live-route registry the same-process full-stack proxy
   * resolver also reads from -- REQUIRED, not defaulted, and
   * deliberately never constructed by this function. The one process
   * composing both the backend supervisor and (later) the proxy resolver
   * must own exactly one registry instance and pass the SAME instance to
   * both; a silently-constructed fallback here would let that composition
   * accidentally create two independent, disagreeing registries (the
   * supervisor registering routes nobody's resolver ever reads) with no
   * type or runtime error to catch it. */
  liveRuntimeRegistry: LiveBackendRuntimeRouteRegistry
}

/**
 * Wires the real, non-fake backend-v1 runtime pipeline: fetch -> install (via
 * the same `GVisorSandboxProvisioner` + `RunscCommandRunner` primitives the
 * static pipeline uses, `network: "sandbox"` for `npm ci`) -> start (via the
 * new `GVisorBackendRuntimeProcess`, an ingress-only network namespace, never
 * `network: "sandbox"`'s NAT'd egress) -> supervised until stopped.
 *
 * Wired into `services/production/server.ts` for M9 Phase 3B1. The
 * ingress-only network policy this depends on
 * (`VethNatNetworkProvisioner.createIngressOnly`,
 * `NetworkOrphanReaper`/`subnetAllocator.ts`'s `policy` field) has full unit
 * coverage; live-host deployment and real full-stack E2E remain Phase 3B2.
 */
export function composeProductionBackendRuntime(
  controlPlane: BackendRuntimeControlPlane,
  options: ComposeProductionBackendRuntimeOptions,
): BackendRuntimeSupervisor {
  if (
    Boolean(options.temporaryDatabaseProvisioner) !==
    Boolean(options.databaseCredentialFilesystem)
  ) {
    throw new Error(
      "Temporary-database provisioning and credential filesystem dependencies must be configured together.",
    )
  }
  if (
    Boolean(options.userEnvironmentSource) !==
    Boolean(options.userEnvironmentFilesystem)
  ) {
    throw new Error(
      "User environment source and filesystem dependencies must be configured together.",
    )
  }
  const byteStore = new ArchiveByteStore()
  const extraction = new ExtractionState()

  const sandbox = new GVisorSandboxProvisioner({
    baseRootfsImage: options.baseRootfsImage,
    bundlesRootDir: options.bundlesRootDir,
    runscBinaryPath: options.runscBinaryPath,
    runscRootDir: options.runscRootDir,
    processRunner: options.processRunner,
    networkProvisioner: options.networkProvisioner,
    diskManager: options.diskManager,
    rootfsCopier: options.rootfsCopier,
    admissionObserver: options.sandboxAdmissionObserver,
  })
  const installRunner = new RunscCommandRunner({
    network: "sandbox",
    runscBinaryPath: options.runscBinaryPath,
    runscRootDir: options.runscRootDir,
    processRunner: options.processRunner,
    resolveDnsConfig: options.resolveDnsConfig,
  })
  const runtimeProcessStarter = new GVisorBackendRuntimeProcess({
    runscBinaryPath: options.runscBinaryPath,
    runscRootDir: options.runscRootDir,
    processRunner: options.processRunner,
    resolveDnsConfig: options.resolveDnsConfig,
    maxRuntimeMs: options.maxRuntimeMs,
    generatedSecretFilesystem: options.generatedSecretFilesystem,
    databaseCredentialFilesystem: options.databaseCredentialFilesystem,
    userEnvironmentFilesystem: options.userEnvironmentFilesystem,
  })

  return new BackendRuntimeSupervisor(
    controlPlane,
    new GitHubCommitArchiveFetcher(byteStore, {
      codeloadBaseUrl: options.codeloadBaseUrl,
    }),
    byteStore,
    extraction,
    sandbox,
    installRunner,
    runtimeProcessStarter,
    options.liveRuntimeRegistry,
    {
      installTimeoutMs: options.installTimeoutMs,
      readinessTimeoutMs: options.readinessTimeoutMs,
      secretBroker: options.secretBroker,
      temporaryDatabaseProvisioner: options.temporaryDatabaseProvisioner,
      userEnvironmentSource: options.userEnvironmentSource,
      cleanup: (runtimeId) => {
        extraction.delete(runtimeId)
      },
    },
  )
}
