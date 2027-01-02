import { GitHubClient } from "../../core/github/client"
import { KnownRepositoryFilesLoader } from "../../core/github/knownFiles"
import { GitHubAppOAuth } from "../preview-api/githubAppOAuth"
import { readGitHubAppOAuthConfig } from "../preview-api/githubAppOAuthConfig"
import { GitHubPreviewPlanResolver } from "../preview-api/githubPlanResolver"
import { PgPoolDatabase } from "../preview-api/postgres/database"
import { PreviewSessionAuth } from "../preview-api/previewSessionAuth"
import { PreviewSessionIssuer } from "../preview-api/previewSession"
import { readPostgresConfig } from "../preview-api/postgres/config"
import { applyPostgresMigrations } from "../preview-api/postgres/migrate"
import { composePostgresControlPlane } from "../preview-api/postgres/compose"
import { readPreviewApiServerConfig } from "../preview-api/serverConfig"
import { createConfiguredGitHubGateway } from "../preview-api/githubGatewayConfig"
import { startNodePreviewApi } from "../preview-api/startNodeServer"
import { composeProductionWorker } from "../preview-worker/gvisor/composeProductionWorker"
import { createProductionResourceAdmission } from "./resourceAdmissionRuntime"
import { GVisorOrphanReaper } from "../preview-worker/gvisor/gvisorOrphanReaper"
import { VethNatNetworkProvisioner } from "../preview-worker/gvisor/networkNamespace"
import { NetworkOrphanReaper } from "../preview-worker/gvisor/networkOrphanReaper"
import { NetworkAllocationRegistry } from "../preview-worker/gvisor/networkAllocationRegistry"
import { LoopbackSandboxDiskManager } from "../preview-worker/gvisor/sandboxDisk"
import {
  NETWORK_POOL_SIZE,
  NetworkLeaseManager,
} from "../preview-worker/gvisor/subnetAllocator"
import { trackMaintenance } from "../shared/maintenanceObserver"
import { PreviewWorkerLoop } from "../preview-worker/workerLoop"
import { expectedJobOutsideBytes } from "../preview-worker/gvisor/gvisorSandboxProvisioner"
import { composeWorkerObservability } from "./workerObservability"
import { composeMetricsRuntime } from "../observability/metricsRuntime"
import { readPackageVersion } from "../observability/packageVersion"
import { runArtifactCachePurge } from "../preview-api/postgres/artifactCache"
import { WorkerLoopActivityTracker } from "../shared/workerActivity"
import {
  MaintenanceHeartbeat,
  ReadinessProbe,
  databaseCheck,
  diskCheck,
  maintenanceCheck,
  workerFamilyCheck,
  type ReadinessCheck,
} from "./readiness"
import { PostgresProductionArtifactStore } from "../preview-api/postgres/productionArtifactStore"
import { PostgresPreviewQuota } from "../preview-api/postgres/quota"
import { GitHubBackendRuntimePlanResolver } from "../backend-runtime-api/githubRuntimePlanResolver"
import { BackendRuntimeControlPlane } from "../backend-runtime-api/controlPlane"
import {
  InMemoryBackendRuntimeQueue,
  InMemoryBackendRuntimeStore,
} from "../backend-runtime-api/inMemoryAdapters"
import { composeProductionBackendRuntime } from "../preview-worker/gvisor/composeProductionBackendRuntime"
import { BackendRuntimeWorkerLoop } from "../backend-runtime-worker/backendRuntimeWorkerLoop"
import { composePostgresFullStackPreview } from "../fullstack-preview-api/postgres/compose"
import { FullStackPreviewSupervisor } from "../fullstack-preview-worker/fullStackPreviewSupervisor"
import { FullStackPreviewWorkerLoop } from "../fullstack-preview-worker/fullStackPreviewWorkerLoop"
import { FullStackPreviewStartupReconciler } from "../fullstack-preview-worker/startupReconciler"
import { readProductionConfig } from "./config"
import { createProductionFullStackRoutingInfrastructure } from "./fullStackRoutingInfrastructure"
import { initializeProductionGeneratedSecretRuntime } from "./generatedSecretRuntime"
import {
  initializeProductionTemporaryDatabaseRuntime,
  temporaryDatabaseBackendDependencies,
  temporaryDatabaseMaintenanceTasks,
} from "./temporaryDatabaseRuntime"
import {
  initializeProductionUserEnvironmentRuntime,
  userEnvironmentMaintenanceTasks,
} from "./userEnvironmentRuntime"
import {
  ensureProductionDiskLayout,
  ensureProductionPreflight,
  ensureSandboxDiskCapability,
} from "./preflight"

/**
 * Production launcher for a single untrusted-code preview host: real gVisor
 * sandboxing (`GVisorSandboxProvisioner`/`RunscCommandRunner`, wired by
 * `composeProductionWorker`) instead of
 * services/local-preview/devServer.ts's unsandboxed dev adapters
 * (`LocalDevSandboxProvisioner`/`HostCommandRunner`, via
 * `composeLocalDevWorker`). Kept as a fully separate entrypoint precisely so
 * devServer.ts's own behavior never has to change to accommodate this --
 * they share the Preview API/PostgreSQL control-plane wiring but nothing
 * about how jobs actually run.
 *
 * Refuses to start unless `ensureProductionPreflight()` confirms every host
 * prerequisite gVisor sandboxing/networking silently assumes -- see
 * preflight.ts for the full list and why each one matters.
 *
 * Artifacts are served by `ProductionArtifactHost` (artifactHost.ts): one
 * fixed loopback listener routing by Host header to
 * `<artifact-id>.<PEEPHOLE_ARTIFACT_BASE_DOMAIN>`, with expiry persisted in
 * PostgreSQL so it survives a restart -- not
 * services/local-preview/artifactHost.ts's `LocalArtifactHost`, which is
 * development-only (one HTTP server per artifact on a random port,
 * in-memory expiry that a restart silently wipes). NOT done here: the
 * reverse proxy, DNS, and TLS that would actually make that domain
 * reachable from outside this host -- the listener stays loopback-only
 * until that separately-scoped step.
 */

async function main(): Promise<void> {
  const productionConfig = readProductionConfig(process.env)
  const diskManager = new LoopbackSandboxDiskManager({
    bundlesRootDir: productionConfig.bundlesRootDir,
    hardLimitBytes: productionConfig.sandboxDiskBytes,
    minimumHostReserveBytes: productionConfig.hostDiskReserveBytes,
  })

  await ensureProductionPreflight({
    baseRootfsImage: productionConfig.baseRootfsImage,
  })

  const database = new PgPoolDatabase(readPostgresConfig(process.env).pool)
  await applyPostgresMigrations(database)

  const orphanReaper = new GVisorOrphanReaper({
    runscRootDir: productionConfig.runscRootDir,
    maxAgeMs: productionConfig.orphanReaperMaxAgeMs,
    diskManager,
  })
  // Startup safety gate: no worker can allocate a new loop device or bundle
  // until all marker-owned resources left by an earlier process have been
  // reconciled against authoritative runsc state.
  await orphanReaper.reapAll()
  const networkLeaseManager = new NetworkLeaseManager({
    leaseDir: productionConfig.networkLeaseDir,
  })
  const networkActivityRegistry = new NetworkAllocationRegistry()
  const networkOrphanReaper = new NetworkOrphanReaper({
    leaseManager: networkLeaseManager,
    activityRegistry: networkActivityRegistry,
  })
  // Network leases are the durable ownership source for netns/veth/firewall
  // cleanup. A failure here aborts startup before listeners or workers exist.
  await networkOrphanReaper.reapAll()
  await ensureSandboxDiskCapability(diskManager)
  await ensureProductionDiskLayout({
    bundlesRootDir: productionConfig.bundlesRootDir,
    artifactStorageDir: productionConfig.artifactStorageDir,
  })
  const generatedSecrets = await initializeProductionGeneratedSecretRuntime({
    secretRootDir: productionConfig.generatedSecretRootDir,
    baseRootfsImage: productionConfig.baseRootfsImage,
    bundlesRootDir: productionConfig.bundlesRootDir,
    artifactStorageDir: productionConfig.artifactStorageDir,
    orphanReaperMaxAgeMs: productionConfig.orphanReaperMaxAgeMs,
  })
  // M11 (default OFF): null unless PEEPHOLE_TEMPORARY_DATABASES=1. Even while
  // disabled it clears leftover database-credential files and refuses startup
  // on any non-terminal ownership row, without contacting the tenant. When
  // enabled, tenant capability and both startup reapAll() passes complete
  // here, before FullStack reconciliation and before any listener/worker;
  // a failure aborts startup instead of running without database support.
  const temporaryDatabases = await initializeProductionTemporaryDatabaseRuntime(
    {
      config: productionConfig.temporaryDatabases,
      controlDatabase: database,
      bundlesRootDir: productionConfig.bundlesRootDir,
      artifactStorageDir: productionConfig.artifactStorageDir,
      generatedSecretRootDir: productionConfig.generatedSecretRootDir,
      orphanReaperMaxAgeMs: productionConfig.orphanReaperMaxAgeMs,
    },
  )

  // M12 (default OFF): null broker unless PEEPHOLE_USER_ENVIRONMENT=1. Even
  // while disabled it clears leftover user-env files at startup. When
  // enabled, the capability gate (tmpfs root, rootfs placeholder, M12-aware
  // bootstrap) must pass before any listener or worker exists.
  const userEnvironment = await initializeProductionUserEnvironmentRuntime({
    config: productionConfig.userEnvironment,
    baseRootfsImage: productionConfig.baseRootfsImage,
    forbiddenRoots: [
      productionConfig.bundlesRootDir,
      productionConfig.artifactStorageDir,
      productionConfig.generatedSecretRootDir,
      productionConfig.temporaryDatabases.credentialRootDir,
    ],
    orphanReaperMaxAgeMs: productionConfig.orphanReaperMaxAgeMs,
  })

  const artifactStore = new PostgresProductionArtifactStore(database)
  const routing = createProductionFullStackRoutingInfrastructure({
    database,
    artifactStore,
    artifactStorageDir: productionConfig.artifactStorageDir,
    artifactPort: productionConfig.artifactPort,
    artifactTlsAskPort: productionConfig.artifactTlsAskPort,
    artifactBaseDomain: productionConfig.artifactBaseDomain,
    trustedAppOrigin: productionConfig.trustedAppOrigin,
  })

  const github = new GitHubClient({
    getToken: () => process.env.PEEPHOLE_GITHUB_TOKEN,
  })
  const planResolver = new GitHubPreviewPlanResolver(
    github,
    new KnownRepositoryFilesLoader(github),
  )
  const backendPlanResolver = new GitHubBackendRuntimePlanResolver(github)
  // One explicit policy instance means standalone static and full-stack
  // admission use identical limits and durable scope-key semantics.
  const previewQuota = new PostgresPreviewQuota(database)

  const composition = composePostgresControlPlane({
    database,
    planResolver,
    artifactSigner: routing.artifactHost,
    quotaProvider: previewQuota,
    controlPlane: { runnerVersion: "production-2" },
    queue: { singleflight: productionConfig.queueSingleflight },
  })
  if (productionConfig.queueSingleflight)
    console.log("[peephole] queue singleflight arbitration is on")
  const backendQueue = new InMemoryBackendRuntimeQueue()
  const backendControlPlane = new BackendRuntimeControlPlane(
    backendPlanResolver,
    new InMemoryBackendRuntimeStore(),
    backendQueue,
    {
      onFailureEvidence: (event) => {
        console.info(
          "[peephole] backend runtime failure evidence",
          JSON.stringify(event),
        )
      },
      onDiagnostics: (event) => {
        if (event.primaryFailureCode || event.cleanupFailureCode !== "NONE") {
          console.info(
            "[peephole] backend runtime diagnostics",
            JSON.stringify(event),
          )
        }
      },
    },
  )
  const fullStackComposition = composePostgresFullStackPreview({
    database,
    frontendPlanResolver: planResolver,
    backendPlanResolver,
    quota: previewQuota,
    controlPlane: userEnvironment.enabled
      ? { userEnvironmentBroker: userEnvironment.broker }
      : undefined,
  })
  const routingActivator = routing.createActivator(
    fullStackComposition.controlPlane,
    backendControlPlane,
  )

  const networkProvisioner = new VethNatNetworkProvisioner({
    leaseManager: networkLeaseManager,
    activityRegistry: networkActivityRegistry,
  })
  const workerObservability = composeWorkerObservability()
  const apiConfig = readPreviewApiServerConfig(process.env)
  // Readiness (docs/READINESS_DESIGN.md): only the loops constructed below are
  // checked; the trackers are handed to those loops further down.
  const staticActivity = Array.from(
    { length: productionConfig.workerConcurrency },
    () => new WorkerLoopActivityTracker(),
  )
  const backendActivity = new WorkerLoopActivityTracker()
  const fullStackActivity = new WorkerLoopActivityTracker()
  const maintenanceHeartbeat = new MaintenanceHeartbeat()
  // The base rootfs does not change while the process runs: measure it once.
  let jobOutsideBytes: Promise<number> | undefined
  const cachedJobOutsideBytes = (): Promise<number> => {
    jobOutsideBytes ??= expectedJobOutsideBytes(
      productionConfig.baseRootfsImage,
    ).catch((error: unknown) => {
      jobOutsideBytes = undefined
      throw error
    })
    return jobOutsideBytes
  }
  const resourceAdmission = await createProductionResourceAdmission({
    config: productionConfig.resourceAdmission,
    disk: diskManager,
    expectedOutsideBytes: cachedJobOutsideBytes,
    hardLimitBytes: productionConfig.sandboxDiskBytes,
  }).catch(() => {
    throw new Error("Resource admission initialization failed.")
  })
  const readiness = new ReadinessProbe({
    checks: [
      databaseCheck([
        () => composition.isReady(),
        () => fullStackComposition.isReady(),
      ]),
      diskCheck(diskManager, cachedJobOutsideBytes),
      workerFamilyCheck("static", staticActivity),
      workerFamilyCheck("backend", [backendActivity]),
      workerFamilyCheck("fullstack", [fullStackActivity]),
      maintenanceCheck(
        maintenanceHeartbeat,
        productionConfig.maintenanceIntervalMs,
      ),
    ].filter((check): check is ReadinessCheck => check !== undefined),
  })

  // Metrics (docs/METRICS_DESIGN.md, M2/M3): composed here so the API can be handed
  // the request observers; only the listener is started later. Off unless
  // PEEPHOLE_METRICS=1: then the observers are undefined and nothing is attached.
  const metrics = composeMetricsRuntime({
    env: process.env,
    otherPorts: [
      apiConfig.port,
      productionConfig.artifactPort,
      productionConfig.artifactTlsAskPort,
    ],
    workerMetrics: workerObservability.metrics,
    // M4 collectors: background reads only (shared state through the product
    // pool in short READ ONLY transactions, the readiness probe's last results,
    // this process, the worker loop states). None exists when metrics are off.
    collectors: {
      database,
      singleflight: productionConfig.queueSingleflight,
      readiness,
      workerLoops: {
        static: staticActivity,
        backend: [backendActivity],
        fullstack: [fullStackActivity],
      },
      // M5 host collectors: read-only views of the objects this process already owns
      host: {
        sandbox: {
          disk: diskManager,
          expectedOutsideBytes: cachedJobOutsideBytes,
        },
        network: {
          countLeases: async () =>
            (await networkLeaseManager.listOwnedLeases()).length,
          poolCapacity: NETWORK_POOL_SIZE,
        },
        maintenanceAgeSeconds: () => maintenanceHeartbeat.ageMs() / 1000,
      },
    },
    version: readPackageVersion,
    log: (line) => console.log(line),
  })

  // M6: the end-to-end latency observer exists only when metrics are on
  if (metrics.preview)
    composition.controlPlane.setLatencyObserver(metrics.preview)
  resourceAdmission?.gate.setObserver(metrics.resourceAdmission)

  const worker = composeProductionWorker(composition.controlPlane, {
    admission: resourceAdmission,
    log: workerObservability.sink,
    baseRootfsImage: productionConfig.baseRootfsImage,
    bundlesRootDir: productionConfig.bundlesRootDir,
    runscRootDir: productionConfig.runscRootDir,
    artifactStorageDir: productionConfig.artifactStorageDir,
    diskManager,
    networkProvisioner,
    sandboxAdmissionObserver: metrics.sandbox,
  })
  const backendSupervisor = composeProductionBackendRuntime(
    backendControlPlane,
    {
      baseRootfsImage: productionConfig.baseRootfsImage,
      bundlesRootDir: productionConfig.bundlesRootDir,
      runscRootDir: productionConfig.runscRootDir,
      diskManager,
      networkProvisioner,
      sandboxAdmissionObserver: metrics.sandbox,
      liveRuntimeRegistry: routing.liveRuntimeRegistry,
      secretBroker: generatedSecrets.secretBroker,
      generatedSecretFilesystem: generatedSecrets.filesystem,
      ...temporaryDatabaseBackendDependencies(temporaryDatabases),
      ...(userEnvironment.enabled
        ? {
            userEnvironmentSource: userEnvironment.broker,
            userEnvironmentFilesystem: userEnvironment.filesystem,
          }
        : {}),
    },
  )
  const fullStackSupervisor = new FullStackPreviewSupervisor(
    fullStackComposition.controlPlane,
    composition.controlPlane,
    composition.artifacts,
    backendControlPlane,
    {
      routingActivator,
      liveRuntimeResolver: routing.liveRuntimeRegistry,
    },
  )

  // Physical orphan cleanup above is authoritative for old process-local
  // backend resources. Only now may durable parents be terminalized, and
  // this must finish before any listener can serve a stale ready row.
  await new FullStackPreviewStartupReconciler(
    fullStackComposition.store,
    fullStackComposition.queue,
    fullStackComposition.controlPlane,
    composition.controlPlane,
  ).reconcile()

  const artifactAddress = await routing.artifactHost.listen()
  const tlsAskAddress = await routing.tlsAskServer.listen()

  const sessionIssuer = new PreviewSessionIssuer(
    readRequiredSessionSigningSecret(),
  )
  const sessionAuth = new PreviewSessionAuth(sessionIssuer)
  const githubAppOAuth = new GitHubAppOAuth(
    readGitHubAppOAuthConfig(process.env),
  )
  // Off unless explicitly enabled; it also self-disables unless the token is
  // proven public-only (see docs/GITHUB_API_REQUEST_OPTIMIZATION.md).
  const githubGateway = createConfiguredGitHubGateway(process.env)
  const api = await startNodePreviewApi({
    httpObserver: metrics.http,
    admissionObserver: metrics.admission,
    controlPlane: composition.controlPlane,
    fullStackControlPlane: fullStackComposition.controlPlane,
    githubGateway: githubGateway
      ? (request) => githubGateway.handle(request)
      : undefined,
    config: apiConfig,
    resolveRequester: (request) => sessionAuth.resolve(request),
    beginGitHubAuth: (request) =>
      githubAppOAuth.createAuthorizationUrl(request.url ?? "/"),
    completeGitHubAuth: (request) =>
      githubAppOAuth.completeCallback(request.url ?? "/"),
    issueSession: (_request, body) =>
      githubAppOAuth.issueSession(body, sessionIssuer),
    isReady: () => readiness.isReady(),
  })

  const staticWorkerController = new AbortController()
  const backendWorkerController = new AbortController()
  const fullStackWorkerController = new AbortController()
  const workerLoops = Array.from(
    { length: productionConfig.workerConcurrency },
    (_unused, index) =>
      new PreviewWorkerLoop(composition.queue, worker, {
        workerId: `production-${String(process.pid)}-${String(index)}`,
        log: workerObservability.sink,
        activity: staticActivity[index],
        onError: (error) =>
          console.error("[peephole] worker loop error", error),
      }),
  )
  const workerLoopsDone = Promise.all(
    workerLoops.map((loop) =>
      loop.runUntilStopped(staticWorkerController.signal),
    ),
  )
  // Intentional order: child consumers are running before the one
  // full-stack orchestration loop can enqueue either child type.
  const backendWorkerLoop = new BackendRuntimeWorkerLoop(
    backendQueue,
    backendSupervisor,
    {
      workerId: `backend-production-${String(process.pid)}`,
      activity: backendActivity,
      onError: (error) =>
        console.error("[peephole] backend worker loop error", error),
    },
  )
  const backendWorkerDone = backendWorkerLoop.runUntilStopped(
    backendWorkerController.signal,
  )
  const fullStackWorkerLoop = new FullStackPreviewWorkerLoop(
    fullStackComposition.queue,
    fullStackSupervisor,
    {
      workerId: `fullstack-production-${String(process.pid)}`,
      activity: fullStackActivity,
      onError: (error) =>
        console.error("[peephole] full-stack worker loop error", error),
    },
  )
  const fullStackWorkerDone = fullStackWorkerLoop.runUntilStopped(
    fullStackWorkerController.signal,
  )

  let maintenanceRunning: Promise<void> | undefined
  const maintain = () => {
    if (maintenanceRunning) return
    // Metrics only watch each task's promise (docs/METRICS_DESIGN.md 6.5): values and
    // rejections reach Promise.all as before, and with metrics off `track` returns
    // the very same promise.
    const track = <T>(
      task: Parameters<typeof trackMaintenance>[1],
      promise: Promise<T>,
      options?: Parameters<typeof trackMaintenance<T>>[3],
    ) => trackMaintenance(metrics.maintenance, task, promise, options)
    // The purge swallows its own failure (it logs and returns 0): the same log
    // line, seen here, is what tells a failed purge from one with nothing to remove.
    let purgeFailed = false
    maintenanceRunning = Promise.all([
      track("container", orphanReaper.reap()),
      track("network", networkOrphanReaper.reap(), { reaped: () => undefined }),
      track("secret", generatedSecrets.orphanReaper.reap()),
      track("artifact_host", routing.artifactHost.reap()),
      track(
        "cache_purge",
        runArtifactCachePurge(composition.artifacts, (line) => {
          purgeFailed = true
          console.error(line)
        }),
        { result: () => (purgeFailed ? "error" : "ok") },
      ),
      ...temporaryDatabaseMaintenanceTasks(temporaryDatabases).map(
        (promise, index) =>
          track(index === 0 ? "database" : "credential", promise),
      ),
      ...userEnvironmentMaintenanceTasks(userEnvironment).map(
        (promise, index) =>
          track(index === 0 ? "user_env" : "user_env_sweep", promise),
      ),
    ])
      .then(() => undefined)
      .catch((error: unknown) =>
        console.error("[peephole] cleanup failed; will retry", error),
      )
      .finally(() => {
        maintenanceRunning = undefined
        maintenanceHeartbeat.tickFinished()
      })
  }
  maintain()
  const maintenanceTimer = setInterval(
    maintain,
    productionConfig.maintenanceIntervalMs,
  )
  maintenanceTimer.unref()

  console.log(
    `[peephole] preview API listening on http://${api.address.address}:${api.address.port} (loopback only)`,
  )
  console.log(
    `[peephole] artifact host listening on http://${artifactAddress.host}:${String(artifactAddress.port)} (loopback only; not yet reachable as https://<artifact-id>.${productionConfig.artifactBaseDomain}/ -- no reverse proxy/DNS/TLS in front of it yet)`,
  )
  console.log(
    `[peephole] production workers running with real gVisor sandboxing, static concurrency=${String(productionConfig.workerConcurrency)}, backend concurrency=1, full-stack orchestration concurrency=1`,
  )

  console.log(
    `[peephole] TLS ask listening on http://${tlsAskAddress.host}:${String(tlsAskAddress.port)}/check (loopback only)`,
  )

  // Metrics listener (composed before the API, see above): never a condition of this
  // server starting or stopping; start(), stop() do not throw.
  // not awaited: start() is bounded, never rejects, and a shutdown during it
  // is handled by metrics.stop(); the server's own start-up never waits for it
  void metrics.start()

  let shuttingDown = false
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return
    shuttingDown = true
    readiness.setShuttingDown()
    clearInterval(maintenanceTimer)
    console.log(`[peephole] received ${signal}, shutting down...`)
    fullStackWorkerController.abort()
    await fullStackWorkerDone.catch(() => undefined)
    backendWorkerController.abort()
    await backendWorkerDone.catch(() => undefined)
    resourceAdmission?.gate.close()
    staticWorkerController.abort()
    await workerLoopsDone.catch(() => undefined)
    workerObservability.logSnapshot()
    await metrics.stop()
    await maintenanceRunning
    await api.stop()
    await routing.tlsAskServer.close()
    await routing.artifactHost.close()
    // Workers and maintenance are finished, so no revoke/reap still needs
    // either pool; the tenant pool closes before the control-plane pool.
    await temporaryDatabases?.close()
    await database.close()
    process.exit(0)
  }

  process.on("SIGINT", () => void shutdown("SIGINT"))
  process.on("SIGTERM", () => void shutdown("SIGTERM"))
}

/**
 * Unlike services/local-preview/devServer.ts's fallback to a random,
 * process-lifetime-only secret (acceptable there -- a dev restart just
 * forces a silent re-login), production must not accept an unconfigured or
 * auto-generated signing secret: it would either sign every active user out
 * on every restart/deploy, or -- worse -- differ across a multi-process
 * deployment and make sessions issued by one process fail verification on
 * another.
 */
function readRequiredSessionSigningSecret(): string {
  const configured = process.env.PEEPHOLE_SESSION_SIGNING_SECRET

  if (!configured) {
    throw new Error(
      "PEEPHOLE_SESSION_SIGNING_SECRET is required in production.",
    )
  }

  return configured
}

main().catch((error) => {
  console.error("[peephole] production server failed to start", error)
  process.exit(1)
})
