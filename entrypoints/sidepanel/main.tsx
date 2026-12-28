import { StrictMode } from "react"
import { createRoot } from "react-dom/client"

import { createRepositoryAnalysisMessageLoader } from "../../core/analyzer/messages"
import { createBuildTargetAnalysisMessageLoader } from "../../core/analyzer/targetMessages"
import { BackendRuntimeApiClient } from "../../core/backendRuntime/apiClient"
import { FullStackPreviewApiClient } from "../../core/fullstack/apiClient"
import { createRepositoryBranchesMessageLoader } from "../../core/github/branchMessages"
import { createLiveDeploymentMessageLoader } from "../../core/github/liveDeploymentMessages"
import { PreviewApiClient } from "../../core/preview/apiClient"
import {
  PREVIEW_SERVICE_RETIRED_MESSAGE,
  resolvePreviewServiceConfig,
  type PreviewServiceBuildConfig,
} from "../../core/preview/config"
import { connectGitHub } from "../../core/preview/githubConnection"
import { clearSessionForRetiredService } from "../../core/preview/retiredService"
import {
  clearStoredPreviewSession,
  getStoredPreviewSession,
} from "../../core/preview/sessionStorage"
import {
  parseSidePanelRepository,
  parseSidePanelTabId,
} from "../../core/sidepanel/messages"
import {
  createGitHubThemeMessageClient,
  subscribeToGitHubThemeUpdates,
} from "../../core/sidepanel/themeMessages"
import { SidePanelApp } from "./App"
import {
  createTabFullStackControlStore,
  type RetainedFullStackControl,
} from "../../core/sidepanel/fullStackRetention"
import {
  createNavigationBarrier,
  PREPARE_SIDE_PANEL_NAVIGATION,
} from "../../core/sidepanel/navigationBarrier"
import { UserEnvironmentEnabledContext } from "../../components/userEnvironmentContext"
import { SidePanelThemeController } from "./SidePanelThemeController"
import "./style.css"

const repository = parseSidePanelRepository(window.location.href)
const sourceTabId = parseSidePanelTabId(window.location.href)
const loadRepositoryAnalysis = createRepositoryAnalysisMessageLoader({
  send: (message) => browser.runtime.sendMessage(message),
})
const loadBuildTargetAnalysis = createBuildTargetAnalysisMessageLoader({
  send: (message) => browser.runtime.sendMessage(message),
})
const loadRepositoryBranches = createRepositoryBranchesMessageLoader({
  send: (message) => browser.runtime.sendMessage(message),
})
const loadRepositoryLiveDeployment = createLiveDeploymentMessageLoader({
  send: (message) => browser.runtime.sendMessage(message),
})
let previewApi: PreviewApiClient | null = null
let backendRuntimeApi: BackendRuntimeApiClient | null = null
let fullStackPreviewApi: FullStackPreviewApiClient | null = null
let reconnectGitHub: (() => Promise<void>) | null = null
let previewArtifactBaseDomain: string | null = null
let previewConfigurationError: string | null = null
let serviceConfig: PreviewServiceBuildConfig | null = null
try {
  serviceConfig = resolvePreviewServiceConfig({
    retired: import.meta.env.WXT_PREVIEW_SERVICE_RETIRED,
    apiBaseUrl: import.meta.env.WXT_PREVIEW_API_BASE_URL,
    artifactBaseDomain: import.meta.env.WXT_PREVIEW_ARTIFACT_BASE_DOMAIN,
  })
} catch (error) {
  previewConfigurationError =
    error instanceof Error
      ? error.message
      : "Preview service configuration is invalid."
}
// SEC-01: a retired (public) build has no remote service at all. The remote
// features below are forced off so no retained full-stack state is restored
// and no control is offered; repository analysis is unaffected.
const serviceRetired = serviceConfig?.retired ?? false
if (serviceRetired) {
  previewConfigurationError = PREVIEW_SERVICE_RETIRED_MESSAGE
  void clearSessionForRetiredService()
}
// Production deliberately leaves this false. This is separate from preview
// API configuration so a static-preview deployment can never advertise an
// unwired /v1/backend-runtimes endpoint.
const backendRuntimeEnabled =
  !serviceRetired && import.meta.env.WXT_BACKEND_RUNTIME_ENABLED === "true"
const fullStackPreviewEnabled =
  !serviceRetired && import.meta.env.WXT_FULLSTACK_PREVIEW_ENABLED === "true"
// M12 (D-035): off unless the build opts in AND the server enables
// PEEPHOLE_USER_ENVIRONMENT; the server rejects configuration otherwise.
const userEnvironmentEnabled =
  fullStackPreviewEnabled &&
  import.meta.env.WXT_USER_ENVIRONMENT_ENABLED === "true"

try {
  const previewApiBaseUrl = serviceConfig?.apiBaseUrl ?? null
  previewArtifactBaseDomain = serviceConfig?.artifactBaseDomain ?? null
  previewApi = previewApiBaseUrl
    ? new PreviewApiClient(previewApiBaseUrl, {
        getSession: getStoredPreviewSession,
        clearSession: clearStoredPreviewSession,
      })
    : null
  // Same control-plane origin as the preview API (already covered by its
  // host permission) -- backend-v1 is a separate resource on that host,
  // not a separate service.
  backendRuntimeApi =
    backendRuntimeEnabled && previewApiBaseUrl
      ? new BackendRuntimeApiClient(previewApiBaseUrl, {
          getSession: getStoredPreviewSession,
          clearSession: clearStoredPreviewSession,
        })
      : null
  fullStackPreviewApi =
    fullStackPreviewEnabled && previewApiBaseUrl
      ? new FullStackPreviewApiClient(previewApiBaseUrl, {
          getSession: getStoredPreviewSession,
          clearSession: clearStoredPreviewSession,
        })
      : null
  reconnectGitHub = previewApiBaseUrl
    ? async () => {
        await connectGitHub(previewApiBaseUrl)
      }
    : null
} catch (error) {
  previewConfigurationError =
    error instanceof Error
      ? error.message
      : "Preview service configuration is invalid."
}
const root = document.getElementById("root")

if (!root) {
  throw new Error("Peephole side panel root was not found.")
}

if (sourceTabId !== null) {
  const themeMessages = createGitHubThemeMessageClient({
    send: (message) => browser.runtime.sendMessage(message),
  })
  const themeController = new SidePanelThemeController(
    document.documentElement,
    sourceTabId,
    {
      load: themeMessages.load,
      subscribe: (tabId, onThemeChange) =>
        subscribeToGitHubThemeUpdates(
          browser.runtime.onMessage,
          tabId,
          onThemeChange,
        ),
    },
  )
  themeController.start()
  window.addEventListener("pagehide", () => themeController.stop(), {
    once: true,
  })
}

const store =
  sourceTabId !== null ? createTabFullStackControlStore(sourceTabId) : null
const navigationBarrier = createNavigationBarrier(store)
browser.runtime.onMessage.addListener((message) => {
  if (
    message?.type !== PREPARE_SIDE_PANEL_NAVIGATION ||
    sourceTabId === null ||
    message.tabId !== sourceTabId
  )
    return undefined
  return navigationBarrier.wait().then(() => ({ ok: true }))
})
async function renderPanel() {
  let initialFullStackControl: RetainedFullStackControl | null = null
  let recoveryError: string | null = null
  if (fullStackPreviewEnabled && store) {
    try {
      initialFullStackControl = await store.load()
    } catch {
      navigationBarrier.fail()
      recoveryError =
        "Previous preview controls could not be restored. Reload this panel before starting another full-stack preview."
    }
  }
  navigationBarrier.ready()
  createRoot(root!).render(
    <StrictMode>
      <UserEnvironmentEnabledContext.Provider value={userEnvironmentEnabled}>
        <SidePanelApp
          loadRepositoryAnalysis={loadRepositoryAnalysis}
          loadBuildTargetAnalysis={loadBuildTargetAnalysis}
          loadRepositoryBranches={loadRepositoryBranches}
          loadRepositoryLiveDeployment={loadRepositoryLiveDeployment}
          backendRuntimeApi={backendRuntimeApi}
          backendRuntimeEnabled={backendRuntimeEnabled}
          fullStackPreviewApi={fullStackPreviewApi}
          fullStackPreviewEnabled={fullStackPreviewEnabled && !recoveryError}
          initialFullStackControl={initialFullStackControl}
          persistFullStackControl={
            !recoveryError ? navigationBarrier.save : undefined
          }
          onCreatePendingChange={navigationBarrier.setCreating}
          fullStackRecoveryError={recoveryError}
          connectGitHub={reconnectGitHub}
          previewApi={previewApi}
          previewArtifactBaseDomain={previewArtifactBaseDomain}
          previewConfigurationError={previewConfigurationError}
          repository={repository}
        />
      </UserEnvironmentEnabledContext.Provider>
    </StrictMode>,
  )
}
void renderPanel()
