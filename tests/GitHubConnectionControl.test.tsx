// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"

import { GitHubConnectionControl } from "../components/GitHubConnectionControl"
import { GitHubConnectionError } from "../core/preview/githubConnection"
import type { StoredPreviewSession } from "../core/preview/sessionStorage"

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
  vi.useRealTimers()
  vi.restoreAllMocks()
})

async function renderControl(
  getSession: () => Promise<StoredPreviewSession | null>,
  connectGitHub = vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
) {
  const container = document.createElement("div")
  document.body.append(container)
  const root = createRoot(container)
  roots.push(root)
  await act(async () =>
    root.render(
      <GitHubConnectionControl
        getSession={getSession}
        connectGitHub={connectGitHub}
      />,
    ),
  )
  return { container, root, connectGitHub }
}

describe("GitHubConnectionControl", () => {
  it("disables login until the session check finishes", async () => {
    let resolve!: (value: StoredPreviewSession | null) => void
    const result = await renderControl(
      () =>
        new Promise((r) => {
          resolve = r
        }),
    )
    const button = result.container.querySelector("button")!
    expect(button.textContent).toBe("Checking GitHub connection...")
    expect(button.disabled).toBe(true)
    await act(async () => button.click())
    expect(result.connectGitHub).not.toHaveBeenCalled()
    await act(async () => resolve(null))
    expect(button.textContent).toBe("Connect GitHub")
    expect(button.disabled).toBe(false)
  })

  it("shows connected without offering duplicate login for a valid session", async () => {
    const { container, connectGitHub } = await renderControl(
      async () => validSession,
    )
    expect(container.textContent).toBe("GitHub connected")
    expect(container.querySelector("button")).toBeNull()
    expect(connectGitHub).not.toHaveBeenCalled()
    expect(container.textContent).not.toContain(validSession.token)
  })

  it("prevents double clicks and verifies the existing session after OAuth", async () => {
    let session: StoredPreviewSession | null = null
    let resolve!: () => void
    const connect = vi.fn(
      () =>
        new Promise<void>((r) => {
          resolve = r
        }),
    )
    const { container } = await renderControl(async () => session, connect)
    const button = container.querySelector("button")!
    await act(async () => {
      button.click()
      button.click()
    })
    expect(connect).toHaveBeenCalledOnce()
    expect(button.disabled).toBe(true)
    expect(button.textContent).toBe("Connecting GitHub...")
    await act(async () => {
      session = validSession
      resolve()
    })
    expect(container.textContent).toBe("GitHub connected")
  })

  it("keeps a failed OAuth attempt retryable", async () => {
    let session: StoredPreviewSession | null = null
    const connect = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(
        new GitHubConnectionError("GitHub sign-in was cancelled."),
      )
      .mockImplementationOnce(async () => {
        session = validSession
      })
    const { container } = await renderControl(async () => session, connect)
    await act(async () => container.querySelector("button")!.click())
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "GitHub sign-in was cancelled.",
    )
    expect(container.querySelector("button")!.disabled).toBe(false)
    await act(async () => container.querySelector("button")!.click())
    expect(connect).toHaveBeenCalledTimes(2)
    expect(container.textContent).toBe("GitHub connected")
  })

  it("does not claim success when OAuth returns without a usable session", async () => {
    const { container } = await renderControl(async () => null)
    await act(async () => container.querySelector("button")!.click())
    expect(container.textContent).toContain("did not create a valid session")
    expect(container.textContent).not.toContain("GitHub connected")
  })

  it("uses the Preview panels' five-second expiry guard and updates at expiry", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-10-14T00:00:00Z"))
    const session = { token: "test-session", expiresAt: "2026-10-14T00:00:10Z" }
    const { container } = await renderControl(async () => session)
    expect(container.textContent).toBe("GitHub connected")
    await act(async () => vi.advanceTimersByTimeAsync(5_000))
    expect(container.querySelector("button")?.textContent).toBe(
      "Connect GitHub",
    )
  })
})
