import { StrictMode } from "react"
import { createRoot } from "react-dom/client"

import {
  PREVIEW_SERVICE_RETIRED_MESSAGE,
  resolvePreviewServiceConfig,
} from "../../core/preview/config"
import { clearSessionForRetiredService } from "../../core/preview/retiredService"
import { OptionsApp } from "./App"
import "./style.css"

let previewApiBaseUrl: string | null = null
let configurationError: string | null = null
let serviceRetired = false
try {
  const config = resolvePreviewServiceConfig({
    retired: import.meta.env.WXT_PREVIEW_SERVICE_RETIRED,
    apiBaseUrl: import.meta.env.WXT_PREVIEW_API_BASE_URL,
    artifactBaseDomain: undefined,
  })
  previewApiBaseUrl = config.apiBaseUrl
  serviceRetired = config.retired
  if (config.retired) configurationError = PREVIEW_SERVICE_RETIRED_MESSAGE
} catch (error) {
  configurationError =
    error instanceof Error
      ? error.message
      : "Preview service configuration is invalid."
}

const root = document.getElementById("root")

if (!root) {
  throw new Error("Peephole options root was not found.")
}

// Drop any session an older version left behind before the status is read, so
// a retired build never shows "connected".
const ready = serviceRetired
  ? clearSessionForRetiredService()
  : Promise.resolve()
void ready.then(() => {
  createRoot(root).render(
    <StrictMode>
      <OptionsApp
        configurationError={configurationError}
        previewApiBaseUrl={previewApiBaseUrl}
      />
    </StrictMode>,
  )
})
