// @vitest-environment jsdom

import { act } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"

;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

// Built from parts so the address does not appear as a literal in source.
const LEGACY_IP = ["3", "34", "33", "24"].join(".")
const SESSION_KEY = "peepholePreviewSession"

function installBrowser(initial: Record<string, unknown>) {
  const store = new Map<string, unknown>(Object.entries(initial))
  const fetchSpy = vi.fn(() => Promise.reject(new Error("network blocked")))
  const launchWebAuthFlow = vi.fn()
  vi.stubGlobal("fetch", fetchSpy)
  vi.stubGlobal("browser", {
    storage: {
      session: {
        get: vi.fn(async (key: string) =>
          store.has(key) ? { [key]: store.get(key) } : {},
        ),
        set: vi.fn(async (values: Record<string, unknown>) => {
          for (const [key, value] of Object.entries(values))
            store.set(key, value)
        }),
        remove: vi.fn(async (key: string) => {
          store.delete(key)
        }),
      },
    },
    identity: { getRedirectURL: vi.fn(), launchWebAuthFlow },
  })
  return { store, fetchSpy, launchWebAuthFlow }
}

async function openOptions(env: Record<string, string>): Promise<void> {
  vi.resetModules()
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
  document.body.innerHTML = '<div id="root"></div>'
  await act(async () => {
    await import("../entrypoints/options/main")
  })
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
  }
}

function button(label: string): HTMLButtonElement | undefined {
  return Array.from(document.querySelectorAll("button")).find((candidate) =>
    candidate.textContent?.includes(label),
  )
}

describe("options page entry point", () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    document.body.innerHTML = ""
  })

  it("a retired build never shows an old session as connected and cannot sign in", async () => {
    const { store, fetchSpy, launchWebAuthFlow } = installBrowser({
      [SESSION_KEY]: {
        token: "stale-session-token",
        expiresAt: "2099-01-01T00:00:00.000Z",
      },
    })
    await openOptions({
      WXT_PREVIEW_SERVICE_RETIRED: "true",
      WXT_PREVIEW_API_BASE_URL: `https://api.${LEGACY_IP}.sslip.io/`,
    })

    const text = document.body.textContent ?? ""
    expect(text).toContain("temporarily unavailable")
    expect(text).toContain("disconnected")
    expect(text).not.toContain("connected.")
    expect(store.has(SESSION_KEY)).toBe(false)
    expect(button("Connect GitHub")?.disabled).toBe(true)

    // Even a forced click cannot start the flow.
    await act(async () => {
      button("Connect GitHub")?.click()
    })
    expect(launchWebAuthFlow).not.toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("a build configured with the retired address cannot sign in either", async () => {
    const { fetchSpy, launchWebAuthFlow } = installBrowser({})
    await openOptions({
      WXT_PREVIEW_API_BASE_URL: `https://api.${LEGACY_IP}.sslip.io/`,
    })

    expect(document.body.textContent).toContain("retired")
    expect(button("Connect GitHub")?.disabled).toBe(true)
    await act(async () => {
      button("Connect GitHub")?.click()
    })
    expect(launchWebAuthFlow).not.toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("a local development build still offers sign-in against the local API (control)", async () => {
    installBrowser({})
    await openOptions({ WXT_PREVIEW_API_BASE_URL: "http://127.0.0.1:8787" })

    expect(button("Connect GitHub")?.disabled).toBe(false)
    expect(document.body.textContent).not.toContain("temporarily unavailable")
  })
})
