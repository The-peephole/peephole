import { createRepositoryAnalysisMessageHandler } from "../core/analyzer/messages"
import { RepositoryAnalysisService } from "../core/analyzer/repositoryAnalysisService"
import { BuildTargetAnalysisService } from "../core/analyzer/buildTargetAnalysisService"
import { createBuildTargetAnalysisMessageHandler } from "../core/analyzer/targetMessages"
import { GitHubClient } from "../core/github/client"
import { createGitHubGatewayTransport } from "../core/github/gatewayFetcher"
import { BackendCandidateLoader } from "../core/github/backendCandidateLoader"
import { createRepositoryBranchesMessageHandler } from "../core/github/branchMessages"
import { KnownRepositoryFilesLoader } from "../core/github/knownFiles"
import { RepositoryLiveDeploymentCache } from "../core/github/liveDeploymentCache"
import { createLiveDeploymentMessageHandler } from "../core/github/liveDeploymentMessages"
import { RepositoryMetadataCache } from "../core/github/repositoryMetadataCache"
import { RepositoryDeploymentsLoader } from "../core/github/repositoryDeploymentsLoader"
import { RepositoryStructureLoader } from "../core/github/repositoryStructureLoader"
import { TargetKnownFilesLoader } from "../core/github/targetKnownFiles"
import { clearLegacyStoredGitHubToken } from "../core/github/tokenStorage"
import { resolvePreviewServiceConfig } from "../core/preview/config"
import { clearSessionForRetiredService } from "../core/preview/retiredService"
import {
  clearStoredPreviewSession,
  getStoredPreviewSession,
} from "../core/preview/sessionStorage"
import { createSidePanelNavigation } from "../core/sidepanel/navigation"
import { PREPARE_SIDE_PANEL_NAVIGATION } from "../core/sidepanel/navigationBarrier"
import { createGitHubThemeMessageHandler } from "../core/sidepanel/themeMessages"
import { createSidePanelThemeStore } from "../core/sidepanel/themeStorage"

export default defineBackground(() => {
  void clearLegacyStoredGitHubToken()
  if (isPreviewServiceRetired()) void clearSessionForRetiredService()
  const githubClient = new GitHubClient({
    requestCache: {},
    ...createGitHubTransport(),
  })
  const metadataCache = new RepositoryMetadataCache(githubClient)
  const analysisService = new RepositoryAnalysisService(
    metadataCache.load,
    new KnownRepositoryFilesLoader(githubClient),
    new RepositoryStructureLoader(githubClient),
    new BackendCandidateLoader(githubClient),
  )
  const targetAnalysisService = new BuildTargetAnalysisService(
    new TargetKnownFilesLoader(githubClient),
  )
  const liveDeploymentCache = new RepositoryLiveDeploymentCache(
    new RepositoryDeploymentsLoader(githubClient),
  )
  const handleMessage = createRepositoryAnalysisMessageHandler(
    analysisService.load,
  )
  const handleTargetAnalysisMessage = createBuildTargetAnalysisMessageHandler(
    targetAnalysisService.load,
  )
  const handleRepositoryBranchesMessage =
    createRepositoryBranchesMessageHandler((repository, options = {}) =>
      githubClient.listRepositoryBranches(repository, options.signal),
    )
  const handleLiveDeploymentMessage = createLiveDeploymentMessageHandler(
    liveDeploymentCache.load,
  )
  const sidePanelNavigation = createSidePanelNavigation(
    browser.sidePanel,
    async (tabId) => {
      try {
        const reply = await browser.runtime.sendMessage({
          type: PREPARE_SIDE_PANEL_NAVIGATION,
          tabId,
        })
        if (reply === undefined) return // No panel for this tab has a request to protect.
        if (reply?.ok !== true)
          throw new Error("Preview controls are not ready to hide.")
      } catch (error) {
        // No open panel has any in-flight UI request to protect. Other failures
        // leave Peephole visible; never discard a possibly admitted job's controls.
        if (
          error instanceof Error &&
          error.message ===
            "Could not establish connection. Receiving end does not exist."
        )
          return
        throw error
      }
    },
  )
  const handleSidePanelMessage = sidePanelNavigation.handleMessage
  // Register synchronously so navigation events wake a suspended worker.
  browser.tabs.onUpdated.addListener((tabId, changeInfo) => {
    void sidePanelNavigation.onUpdated(tabId, changeInfo).catch(() => {
      console.warn(
        "Peephole kept its panel available because preview controls were not ready to hide.",
      )
    })
  })
  void sidePanelNavigation.initialize().catch(() => undefined)
  const handleGitHubThemeMessage = createGitHubThemeMessageHandler(
    createSidePanelThemeStore(),
    { send: (message) => browser.runtime.sendMessage(message) },
  )

  browser.runtime.onMessage.addListener(
    (message, sender) =>
      handleGitHubThemeMessage(message, sender) ??
      handleSidePanelMessage(message, sender) ??
      handleRepositoryBranchesMessage(message) ??
      handleLiveDeploymentMessage(message) ??
      handleTargetAnalysisMessage(message) ??
      handleMessage(message),
  )
})

function isPreviewServiceRetired(): boolean {
  try {
    return resolvePreviewServiceConfig({
      retired: import.meta.env.WXT_PREVIEW_SERVICE_RETIRED,
      apiBaseUrl: undefined,
      artifactBaseDomain: undefined,
    }).retired
  } catch {
    return false
  }
}

/**
 * Signed-in users read public GitHub data through the Preview API gateway
 * (server-owned credential, shared cache); everyone else keeps the direct
 * unauthenticated path. Off unless WXT_GITHUB_GATEWAY_ENABLED is "true".
 */
function createGitHubTransport():
  ReturnType<typeof createGitHubGatewayTransport> | Record<string, never> {
  if (import.meta.env.WXT_GITHUB_GATEWAY_ENABLED !== "true") return {}
  let previewApiBaseUrl: string | null
  try {
    // A retired or legacy-origin build resolves to no URL, so the gateway
    // (which would attach the stored session token) is never created and
    // GitHub reads stay on the direct unauthenticated path.
    previewApiBaseUrl = resolvePreviewServiceConfig({
      retired: import.meta.env.WXT_PREVIEW_SERVICE_RETIRED,
      apiBaseUrl: import.meta.env.WXT_PREVIEW_API_BASE_URL,
      artifactBaseDomain: undefined,
    }).apiBaseUrl
  } catch {
    return {}
  }
  return previewApiBaseUrl
    ? createGitHubGatewayTransport({
        previewApiBaseUrl,
        getSession: getStoredPreviewSession,
        clearSession: clearStoredPreviewSession,
      })
    : {}
}
