// @vitest-environment jsdom

import { act } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { LOAD_REPOSITORY_ANALYSIS } from "../core/analyzer/messages"
import { supportedAnalysis } from "./analysisFixture"

;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

// Built from parts so the address does not appear as a literal in source.
const LEGACY_IP = ["3", "34", "33", "24"].join(".")
const SESSION_KEY = "peepholePreviewSession"

interface Harness {
  fetchSpy: ReturnType<typeof vi.fn>
  sessionGet: ReturnType<typeof vi.fn>
  sessionRemove: ReturnType<typeof vi.fn>
  sessionSet: ReturnType<typeof vi.fn>
  sendMessage: ReturnType<typeof vi.fn>
}

// A valid-looking session left behind by an older version of the extension.
const STALE_SESSION = {
  token: "stale-session-token",
  expiresAt: "2099-01-01T00:00:00.000Z",
}

function installBrowser(storedSession?: typeof STALE_SESSION): Harness {
  const fetchSpy = vi.fn(() => Promise.reject(new Error("network blocked")))
  const sessionGet = vi
    .fn()
    .mockResolvedValue(storedSession ? { [SESSION_KEY]: storedSession } : {})
  const sessionRemove = vi.fn().mockResolvedValue(undefined)
  const sessionSet = vi.fn().mockResolvedValue(undefined)
  const sendMessage = vi.fn(async (message: unknown) => {
    const candidate = message as { type?: string; requestId?: string }
    if (candidate.type === LOAD_REPOSITORY_ANALYSIS) {
      return {
        ok: true,
        requestId: candidate.requestId,
        analysis: supportedAnalysis,
      }
    }
    return undefined
  })
  vi.stubGlobal("fetch", fetchSpy)
  vi.stubGlobal("browser", {
    runtime: {
      sendMessage,
      onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    storage: {
      session: { get: sessionGet, set: sessionSet, remove: sessionRemove },
    },
    identity: { getRedirectURL: vi.fn(), launchWebAuthFlow: vi.fn() },
  })
  return { fetchSpy, sessionGet, sessionRemove, sessionSet, sendMessage }
}

async function openSidePanel(env: Record<string, string>): Promise<void> {
  vi.resetModules()
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
  document.body.innerHTML = '<div id="root"></div>'
  const { owner, repo } = supportedAnalysis.repository
  window.history.replaceState(
    {},
    "",
    `/sidepanel.html?owner=${owner}&repo=${repo}`,
  )
  await act(async () => {
    await import("../entrypoints/sidepanel/main")
  })
  // Let the async panel render, the analysis message and the session lookup settle.
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
  }
}

function buttonLabels(): string[] {
  return Array.from(document.querySelectorAll("button")).map(
    (button) => button.textContent ?? "",
  )
}

describe("side panel entry point", () => {
  let harness: Harness
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    document.body.innerHTML = ""
  })

  it("a retired build shows the outage, drops the session and sends nothing", async () => {
    harness = installBrowser(STALE_SESSION)
    await openSidePanel({
      WXT_PREVIEW_SERVICE_RETIRED: "true",
      // Hostile build-time values: all of them must be ignored.
      WXT_PREVIEW_API_BASE_URL: `https://api.${LEGACY_IP}.sslip.io/`,
      WXT_PREVIEW_ARTIFACT_BASE_DOMAIN: `${LEGACY_IP}.nip.io`,
      WXT_FULLSTACK_PREVIEW_ENABLED: "true",
      WXT_BACKEND_RUNTIME_ENABLED: "true",
      WXT_USER_ENVIRONMENT_ENABLED: "true",
      WXT_GITHUB_GATEWAY_ENABLED: "true",
    })

    const text = document.body.textContent ?? ""
    expect(text).toContain("temporarily unavailable")
    expect(text).not.toContain("WXT_PREVIEW_API_BASE_URL")
    expect(buttonLabels().join("|")).not.toContain("Connect GitHub")
    expect(
      Array.from(document.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Build preview"),
      )?.disabled,
    ).toBe(true)

    // The leftover session of an older version is removed...
    expect(harness.sessionRemove).toHaveBeenCalledWith(SESSION_KEY)
    // ...and even with a valid-looking session still in storage nothing is
    // sent anywhere (the panel only reads storage for its own local state),
    // no session is written, and retained full-stack state is never restored
    // (that would read its own storage key).
    expect(harness.fetchSpy).not.toHaveBeenCalled()
    expect(harness.sessionSet).not.toHaveBeenCalled()
    expect(
      harness.sessionGet.mock.calls.every(([key]) => key === SESSION_KEY),
    ).toBe(true)
    // Repository analysis (the independent feature) still ran.
    expect(
      harness.sendMessage.mock.calls.some(
        ([message]) =>
          (message as { type?: string }).type === LOAD_REPOSITORY_ANALYSIS,
      ),
    ).toBe(true)
  })

  it("an unretired local development build is unchanged (control)", async () => {
    harness = installBrowser()
    await openSidePanel({ WXT_PREVIEW_API_BASE_URL: "http://127.0.0.1:8787" })

    const text = document.body.textContent ?? ""
    expect(text).not.toContain("temporarily unavailable")
    // The session lookup happens and, with none stored, sign-in is offered.
    expect(harness.sessionGet).toHaveBeenCalledWith(SESSION_KEY)
    expect(buttonLabels().join("|")).toContain("Connect GitHub")
    // Rendering alone never sends a request.
    expect(harness.fetchSpy).not.toHaveBeenCalled()
  })

  it("a build configured with the retired address shows a configuration error and sends nothing", async () => {
    harness = installBrowser(STALE_SESSION)
    await openSidePanel({
      WXT_PREVIEW_API_BASE_URL: `https://api.${LEGACY_IP}.sslip.io/`,
    })

    expect(document.body.textContent).toContain("retired")
    expect(buttonLabels().join("|")).not.toContain("Connect GitHub")
    expect(harness.fetchSpy).not.toHaveBeenCalled()
  })
})
