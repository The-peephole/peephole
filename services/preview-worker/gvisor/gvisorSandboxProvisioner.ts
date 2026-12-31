import { randomBytes } from "node:crypto"
import { mkdir } from "node:fs/promises"
import path from "node:path"

import {
  DEFAULT_ARCHIVE_LIMITS,
  DEFAULT_OUTPUT_LIMITS,
} from "../../../core/runner/archivePolicy"
import { DEFAULT_RUNNER_TIMEOUTS } from "../../../core/runner/runnerLimits"
import type { SandboxProvisioner } from "../ports"
import type { GVisorPreviewWorkspace } from "./gvisorWorkspace"
import type {
  IngressOnlyNetworkNamespaceHandle,
  NetworkNamespaceHandle,
} from "./networkNamespace"
import { VethNatNetworkProvisioner } from "./networkNamespace"
import { NodeProcessRunner } from "./nodeProcessRunner"
import type { ProcessRunner } from "./processRunner"
import { CpArchiveRootfsCopier, type RootfsCopier } from "./rootfsCopy"
import { runscDeleteArgs, runscKillArgs } from "./runscCli"
import {
  directoryLogicalBytes,
  isInsufficientHostDiskSpace,
  LoopbackSandboxDiskManager,
  type SandboxDiskManager,
} from "./sandboxDisk"
import { normalizeSandboxWorkspaceOwnership } from "./sandboxWorkspaceOwnership"

/**
 * What one `allocate` call came to, for metrics: the sandbox was admitted and
 * built, refused by the host-disk admission rule (the typed
 * InsufficientHostDiskSpaceError, never a guess from text), or failed for any
 * other reason.
 */
export type SandboxAdmissionResult = "admitted" | "refused_disk" | "failed"

export interface SandboxAdmissionObserver {
  record(result: SandboxAdmissionResult): void
}

export interface GVisorSandboxProvisionerOptions {
  runscBinaryPath?: string
  runscRootDir?: string
  bundlesRootDir?: string
  baseRootfsImage: string
  jobTimeoutMs?: number
  processRunner?: ProcessRunner
  networkProvisioner?: VethNatNetworkProvisioner
  diskManager?: SandboxDiskManager
  /** Produces the per-job private rootfs copy. Production uses `cp -a` in a
   * separate process; hosts without GNU cp (portable tests) inject a stand-in. */
  rootfsCopier?: RootfsCopier
  /** Test seam for hosts that cannot perform Linux uid/gid ownership changes. */
  normalizeWorkspaceOwnership?: typeof normalizeSandboxWorkspaceOwnership
  now?: () => Date
  /** Optional metrics port; absent, `allocate` is exactly the unobserved call. */
  admissionObserver?: SandboxAdmissionObserver
}

/**
 * Allocates a trusted read-only base-rootfs copy (a private per-job copy made
 * by `cp -a` in a separate process, see rootfsCopy.ts) and a separate,
 * fixed-size loop-backed ext4 workspace. HOME and npm's cache live on that workspace.
 * Admission also accounts for the rootfs copy and bounded publication bytes.
 */
export class GVisorSandboxProvisioner implements SandboxProvisioner {
  private readonly runscBinaryPath: string
  private readonly runscRootDir: string
  private readonly jobTimeoutMs: number
  private readonly processRunner: ProcessRunner
  private readonly networkProvisioner: VethNatNetworkProvisioner
  private readonly diskManager: SandboxDiskManager
  private readonly rootfsCopier: RootfsCopier
  private readonly now: () => Date

  constructor(private readonly options: GVisorSandboxProvisionerOptions) {
    this.runscBinaryPath = options.runscBinaryPath ?? "runsc"
    this.runscRootDir = options.runscRootDir ?? "/var/run/peephole/runsc"
    this.jobTimeoutMs =
      options.jobTimeoutMs ?? DEFAULT_RUNNER_TIMEOUTS.totalJobTimeoutMs
    this.processRunner = options.processRunner ?? new NodeProcessRunner()
    this.networkProvisioner =
      options.networkProvisioner ??
      new VethNatNetworkProvisioner({ processRunner: this.processRunner })
    this.diskManager =
      options.diskManager ??
      new LoopbackSandboxDiskManager({
        bundlesRootDir: options.bundlesRootDir,
        processRunner: this.processRunner,
      })
    this.rootfsCopier =
      options.rootfsCopier ??
      new CpArchiveRootfsCopier({ processRunner: this.processRunner })
    this.now = options.now ?? (() => new Date())
  }

  allocate(jobId: string): Promise<GVisorPreviewWorkspace> {
    const observer = this.options.admissionObserver
    // No observer: the very same promise as before, no extra step.
    if (observer === undefined) return this.allocateUnobserved(jobId)
    return this.allocateUnobserved(jobId).then(
      (workspace) => {
        record(observer, "admitted")
        return workspace
      },
      (error: unknown) => {
        record(
          observer,
          isInsufficientHostDiskSpace(error) ? "refused_disk" : "failed",
        )
        throw error
      },
    )
  }

  private async allocateUnobserved(
    jobId: string,
  ): Promise<GVisorPreviewWorkspace> {
    const futureOutsideBytes = FUTURE_OUTSIDE_BYTES
    const allocation = await this.diskManager.createAllocation({
      expectedOutsideBytes: await expectedJobOutsideBytes(
        this.options.baseRootfsImage,
      ),
    })
    const containerRoot = path.join(allocation.bundleDir, "rootfs")

    try {
      await this.rootfsCopier.copy(this.options.baseRootfsImage, containerRoot)
      // The destination must exist in the OCI rootfs for runtimes that do not
      // create bind targets. It remains 0755 and hidden by the uid-owned ext4
      // mount; the old world-writable rootfs workspace is gone.
      await mkdir(path.join(containerRoot, "workspace"), {
        recursive: true,
        mode: 0o755,
      })
      const archiveStagingRoot = path.join(allocation.bundleDir, "staging")
      await mkdir(archiveStagingRoot, { mode: 0o700 })
      await this.diskManager.updateReservedOutsideBytes(
        allocation,
        futureOutsideBytes,
      )
      const disk = await this.diskManager.mountWorkspace(allocation, {
        remainingOutsideBytes: futureOutsideBytes,
      })

      const deadline = this.now().getTime() + this.jobTimeoutMs
      const containers = new Set<string>()
      let networkNamespace: Promise<NetworkNamespaceHandle> | null = null
      let ingressOnlyNetworkNamespace: Promise<IngressOnlyNetworkNamespaceHandle> | null =
        null
      let ingressOnlyNetworkNamespaceCapability = false
      let destroyPromise: Promise<void> | null = null

      const destroy = async (): Promise<void> => {
        if (destroyPromise) return destroyPromise
        destroyPromise = (async () => {
          const containerErrors: unknown[] = []
          for (const containerId of containers) {
            await this.processRunner
              .run(
                this.runscBinaryPath,
                runscKillArgs({ runscRootDir: this.runscRootDir }, containerId),
                { timeoutMs: 10_000 },
              )
              .catch(() => undefined)
            try {
              const deleted = await this.processRunner.run(
                this.runscBinaryPath,
                runscDeleteArgs(
                  { runscRootDir: this.runscRootDir },
                  containerId,
                ),
                { timeoutMs: 10_000 },
              )
              if (deleted.exitCode !== 0 || deleted.timedOut) {
                throw new Error(
                  `runsc could not delete container ${containerId}.`,
                )
              }
              containers.delete(containerId)
            } catch (error) {
              containerErrors.push(error)
            }
          }
          if (containerErrors.length > 0) {
            throw new AggregateError(
              containerErrors,
              "Container cleanup failed; the mounted sandbox allocation was preserved for reconciliation.",
            )
          }

          const cleanupErrors: unknown[] = []
          if (networkNamespace) {
            try {
              await (await networkNamespace).teardown()
            } catch (error) {
              cleanupErrors.push(error)
            }
          }
          if (ingressOnlyNetworkNamespace) {
            try {
              await (await ingressOnlyNetworkNamespace).teardown()
            } catch (error) {
              cleanupErrors.push(error)
            }
          }
          try {
            await this.diskManager.destroyAllocation(allocation)
          } catch (error) {
            cleanupErrors.push(error)
          }
          if (cleanupErrors.length > 0) {
            throw new AggregateError(
              cleanupErrors,
              "Sandbox cleanup was incomplete; owned resources were preserved for reconciliation.",
            )
          }
        })()

        try {
          await destroyPromise
        } catch (error) {
          destroyPromise = null
          throw error
        }
      }

      return {
        id: jobId,
        rootDir: disk.rootDir,
        archiveStagingRoot,
        bundleDir: allocation.bundleDir,
        remainingMs: () => deadline - this.now().getTime(),
        normalizeExtractedTree: (signal) =>
          (
            this.options.normalizeWorkspaceOwnership ??
            normalizeSandboxWorkspaceOwnership
          )(disk.rootDir, { signal }),
        registerContainer: (containerId) => containers.add(containerId),
        unregisterContainer: (containerId) => containers.delete(containerId),
        listContainers: () => Array.from(containers),
        ensureNetworkNamespace: async (dnsServers) => {
          networkNamespace ??= this.networkProvisioner.create(
            allocation.allocationId,
            dnsServers,
          )
          return (await networkNamespace).path
        },
        ensureIngressOnlyNetworkNamespace: async (options) => {
          const temporaryDatabaseAccess =
            options?.temporaryDatabaseAccess ?? false
          if (ingressOnlyNetworkNamespace) {
            // A workspace's ingress-only namespace is created once and never
            // silently upgraded/downgraded -- a caller that already obtained
            // a non-database namespace must never later gain host
            // PostgreSQL reachability (or vice versa) just by asking again.
            if (
              ingressOnlyNetworkNamespaceCapability !== temporaryDatabaseAccess
            ) {
              throw new Error(
                "Ingress-only network namespace database capability mismatch.",
              )
            }
          } else {
            ingressOnlyNetworkNamespaceCapability = temporaryDatabaseAccess
            // A distinct allocation id from the disk allocation's: the two
            // namespaces are independent leases (install's egress-NAT
            // namespace may still be active when this one is created) and
            // `NetworkAllocationRegistry` rejects a second concurrent
            // activation of the same id.
            ingressOnlyNetworkNamespace =
              this.networkProvisioner.createIngressOnly(
                randomBytes(16).toString("hex"),
                { temporaryDatabaseAccess },
              )
          }
          const handle = await ingressOnlyNetworkNamespace
          return { path: handle.path, peerIp: handle.peerIp }
        },
        destroy,
      }
    } catch (error) {
      try {
        await this.diskManager.destroyAllocation(allocation)
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          "Sandbox allocation failed and its resources could not be cleaned safely.",
          { cause: cleanupError },
        )
      }
      throw error
    }
  }
}

// ArchiveByteStore is currently in-memory. Keeping the compressed archive
// budget in this reservation makes a future disk staging change fail safe.
const FUTURE_OUTSIDE_BYTES =
  DEFAULT_ARCHIVE_LIMITS.maxCompressedBytes +
  DEFAULT_OUTPUT_LIMITS.maxTotalBytes

/**
 * Bytes a job keeps outside its sandbox image on the host: the base rootfs copy
 * plus the archive and output budgets. Shared by allocation and by the
 * readiness disk check so both apply the same admission requirement.
 */
export async function expectedJobOutsideBytes(
  baseRootfsImage: string,
): Promise<number> {
  return (await directoryLogicalBytes(baseRootfsImage)) + FUTURE_OUTSIDE_BYTES
}

function record(
  observer: SandboxAdmissionObserver,
  result: SandboxAdmissionResult,
): void {
  try {
    observer.record(result)
  } catch {
    // metrics never change an allocation's outcome
  }
}
