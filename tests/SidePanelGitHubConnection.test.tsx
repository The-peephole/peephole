// @vitest-environment jsdom

import { act, type ComponentProps } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"

import { SidePanelApp } from "../entrypoints/sidepanel/App"
import { GitHubApiError, GitHubClient } from "../core/github/client"
import { createGitHubGatewayTransport } from "../core/github/gatewayFetcher"
import { toRootBuildTargetAnalysis } from "../core/preview/buildAdapters"
import type { StoredPreviewSession } from "../core/preview/sessionStorage"
import { supportedAnalysis } from "./analysisFixture"

;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true
const validSession = {
  token: "test-session",
  expiresAt: "2099-01-01T00:00:00.000Z",
}
const roots: Root[] = []
afterEach(() => {
  for (const root of roots) act(() => root.unmount())
  roots.length = 0
  document.body.innerHTML = ""
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function renderApp(
  overrides: Partial<ComponentProps<typeof SidePanelApp>> = {},
) {
  const container = document.createElement("div")
  document.body.append(container)
  const root = createRoot(container)
  roots.push(root)
  await act(async () =>
    root.render(
      <SidePanelApp
        repository={{ owner: "react", repo: "react-app" }}
        loadRepositoryAnalysis={async () => supportedAnalysis}
        loadBuildTargetAnalysis={async () =>
          toRootBuildTargetAnalysis(supportedAnalysis)
        }
        loadRepositoryBranches={async () => ({
          defaultBranch: "main",
          branches: ["main"],
          truncated: false,
        })}
        loadRepositoryLiveDeployment={async () => ({
          status: "not-detected",
          candidate: null,
          candidateCount: 0,
          truncated: false,
          evidence: [],
        })}
        connectGitHub={async () => undefined}
        getSession={async () => null}
        clearSession={async () => undefined}
        previewApi={null}
        {...overrides}
      />,
    ),
  )
  return container
}

function headerButton(container: HTMLElement): HTMLButtonElement {
  const button = container.querySelector<HTMLButtonElement>("header button")
  if (!button) throw new Error("Header login is unavailable")
  return button
}

describe("analysis-independent GitHub connection", () => {
  it("is available without a selected repository", async () => {
    const container = await renderApp({ repository: null })
    expect(container.textContent).toContain("No repository selected")
    expect(headerButton(container).textContent).toBe("Connect GitHub")
  })

  it("is available while analysis is still loading", async () => {
    const container = await renderApp({
      loadRepositoryAnalysis: () => new Promise(() => undefined),
    })
    expect(container.textContent).toContain("Resolving and inspecting")
    expect(headerButton(container).disabled).toBe(false)
  })

  it.each([429, 403])(
    "allows login and Retry analysis after a rate-limit error (%s)",
    async (status) => {
      let session: StoredPreviewSession | null = null
      const load = vi.fn(async () => {
        if (!session)
          throw new GitHubApiError(
            "rate-limited",
            "GitHub API rate limit reached.",
            status,
          )
        return supportedAnalysis
      })
      const connect = vi.fn(async () => {
        session = validSession
      })
      const container = await renderApp({
        loadRepositoryAnalysis: load,
        connectGitHub: connect,
        getSession: async () => session,
      })
      expect(container.textContent).toContain("GitHub API rate limit reached.")
      await act(async () => headerButton(container).click())
      expect(container.querySelector("header")?.textContent).toContain(
        "GitHub connected",
      )
      const retry = Array.from(container.querySelectorAll("button")).find(
        (b) => b.textContent === "Retry analysis",
      )!
      await act(async () => retry.click())
      expect(load).toHaveBeenCalledTimes(2)
      expect(container.textContent).not.toContain(
        "GitHub API rate limit reached.",
      )
    },
  )

  it("offers login even when the repository is unsupported", async () => {
    const container = await renderApp({
      loadRepositoryAnalysis: async () => ({
        ...supportedAnalysis,
        preview: { ...supportedAnalysis.preview, mode: "unsupported" },
      }),
    })
    expect(headerButton(container).disabled).toBe(false)
  })

  it("retries a blocked target through Gateway after login without inheriting direct cooldown", async () => {
    let session: StoredPreviewSession | null = null
    const getSession = async () => session
    const now = Date.now()
    const directFetch = vi.fn<typeof fetch>(async (input) => {
      if (String(input).startsWith("https://api.github.com/")) {
        return new Response(JSON.stringify({ message: "rate limited" }), {
          status: 403,
          headers: {
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": String(Math.ceil(now / 1000) + 3600),
          },
        })
      }
      return new Response(
        JSON.stringify({
          type: "file",
          path: "frontend/package.json",
          size: 2,
          encoding: "base64",
          content: "e30=",
        }),
        { status: 200, headers: { "x-peephole-github-gateway": "1" } },
      )
    })
    const transport = createGitHubGatewayTransport({
      previewApiBaseUrl: "https://api.example.com/",
      getSession,
      clearSession: async () => {
        session = null
      },
      directFetch,
      now: () => now,
    })
    const github = new GitHubClient({ ...transport, now: () => now })
    const analysis = {
      ...supportedAnalysis,
      structure: {
        ...supportedAnalysis.structure,
        projects: [
          ...supportedAnalysis.structure.projects,
          {
            path: "frontend",
            isRoot: false,
            role: "project-candidate" as const,
            hasPackageJson: true,
            packageName: "frontend",
            evidence: [],
            warnings: [],
          },
        ],
      },
    }
    const api = { create: vi.fn(), get: vi.fn(), cancel: vi.fn() }
    const container = await renderApp({
      previewApi: api,
      loadRepositoryAnalysis: async () => analysis,
      getSession,
      connectGitHub: async () => {
        session = validSession
      },
      loadBuildTargetAnalysis: async (repo, target) => {
        await github.getRepositoryTextFile(repo, "frontend/package.json", 1024)
        return {
          ...toRootBuildTargetAnalysis(analysis),
          target,
          preview: {
            ...supportedAnalysis.preview,
            contractVersion: "static-v2",
          },
        }
      },
    })
    const select = container.querySelector<HTMLSelectElement>(
      '[name="preview-target"]',
    )!
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLSelectElement.prototype,
        "value",
      )!.set!.call(select, "frontend")
      select.dispatchEvent(new Event("change", { bubbles: true }))
    })
    expect(container.textContent).toContain("GitHub API rate limit reached.")
    expect(directFetch).toHaveBeenCalledTimes(1)
    await act(async () => headerButton(container).click())
    const retry = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === "Retry target analysis",
    )!
    await act(async () => retry.click())
    expect(directFetch).toHaveBeenCalledTimes(2)
    expect(directFetch.mock.calls[1]?.[0]).toEqual(
      new URL("https://api.example.com/v1/github/rest"),
    )
    expect(directFetch.mock.calls[1]?.[1]?.method).toBe("POST")
    expect(container.textContent).not.toContain(
      "GitHub API rate limit reached.",
    )
    expect(select.value).toBe("frontend")
    expect(container.querySelectorAll("header button")).toHaveLength(0)
    expect(
      Array.from(container.querySelectorAll("button")).some(
        (b) => b.textContent === "Connect GitHub",
      ),
    ).toBe(false)
    expect(api.create).not.toHaveBeenCalled()
  })

  it("updates already-mounted Preview login controls when the session changes", async () => {
    let session: StoredPreviewSession | null = null
    let notify: () => void = () => undefined
    vi.stubGlobal("browser", {
      storage: {
        onChanged: {
          addListener: (
            listener: (changes: Record<string, unknown>, area: string) => void,
          ) => {
            notify = () => listener({ peepholePreviewSession: {} }, "session")
          },
          removeListener: vi.fn(),
        },
      },
    })
    const api = { create: vi.fn(), get: vi.fn(), cancel: vi.fn() }
    const container = await renderApp({
      previewApi: api,
      getSession: async () => session,
    })
    expect(
      Array.from(container.querySelectorAll("button")).filter(
        (b) => b.textContent === "Connect GitHub",
      ),
    ).toHaveLength(2)
    await act(async () => {
      session = validSession
      notify()
    })
    expect(container.textContent).toContain("GitHub connected")
    expect(
      Array.from(container.querySelectorAll("button")).some(
        (b) => b.textContent === "Connect GitHub",
      ),
    ).toBe(false)
    expect(container.textContent).toContain("Build preview")
    expect(api.create).not.toHaveBeenCalled()
  })

  it("shares one OAuth attempt between the header and existing Preview login", async () => {
    let session: StoredPreviewSession | null = null
    let resolve!: () => void
    const connect = vi.fn(
      () =>
        new Promise<void>((r) => {
          resolve = r
        }),
    )
    const api = { create: vi.fn(), get: vi.fn(), cancel: vi.fn() }
    const container = await renderApp({
      previewApi: api,
      connectGitHub: connect,
      getSession: async () => session,
    })
    const buttons = Array.from(container.querySelectorAll("button")).filter(
      (b) => b.textContent === "Connect GitHub",
    )
    await act(async () => {
      buttons[0]!.click()
      buttons[1]!.click()
    })
    expect(connect).toHaveBeenCalledOnce()
    await act(async () => {
      session = validSession
      resolve()
    })
    expect(container.textContent).toContain("GitHub connected")
    expect(container.textContent).toContain("Build preview")
    expect(api.create).not.toHaveBeenCalled()
  })

  it("keeps header and mounted Preview controls aligned when the session expires", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-10-14T00:00:00Z"))
    const session = { token: "test-session", expiresAt: "2026-10-14T00:00:10Z" }
    const api = { create: vi.fn(), get: vi.fn(), cancel: vi.fn() }
    const container = await renderApp({
      previewApi: api,
      getSession: async () => session,
    })
    expect(container.textContent).toContain("GitHub connected")
    await act(async () => vi.advanceTimersByTimeAsync(5_000))
    expect(
      Array.from(container.querySelectorAll("button")).filter(
        (b) => b.textContent === "Connect GitHub",
      ),
    ).toHaveLength(2)
    expect(api.create).not.toHaveBeenCalled()
    vi.useRealTimers()
  })
})
