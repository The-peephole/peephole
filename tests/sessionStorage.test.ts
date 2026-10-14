import { afterEach, describe, expect, it, vi } from "vitest"

import {
  clearStoredPreviewSession,
  getStoredPreviewSession,
  setStoredPreviewSession,
  isPreviewSessionUsable,
  subscribeToPreviewSessionChanges,
} from "../core/preview/sessionStorage"

describe("preview session storage", () => {
  afterEach(() => vi.unstubAllGlobals())

  it("accepts only sessions beyond the existing five-second safety window", () => {
    const now = Date.parse("2026-10-14T00:00:00Z")
    expect(isPreviewSessionUsable(null, now)).toBe(false)
    expect(
      isPreviewSessionUsable({ token: "test", expiresAt: "invalid" }, now),
    ).toBe(false)
    expect(
      isPreviewSessionUsable(
        { token: "test", expiresAt: new Date(now + 5_000).toISOString() },
        now,
      ),
    ).toBe(false)
    expect(
      isPreviewSessionUsable(
        { token: "test", expiresAt: new Date(now + 5_001).toISOString() },
        now,
      ),
    ).toBe(true)
  })

  it("observes only the existing session key and removes its listener", () => {
    const addListener = vi.fn()
    const removeListener = vi.fn()
    vi.stubGlobal("browser", {
      storage: { onChanged: { addListener, removeListener } },
    })
    const onChange = vi.fn()
    const unsubscribe = subscribeToPreviewSessionChanges(onChange)
    const listener = addListener.mock.calls[0]![0] as (
      changes: Record<string, unknown>,
      area: string,
    ) => void
    listener({ theme: {} }, "session")
    listener({ peepholePreviewSession: {} }, "local")
    expect(onChange).not.toHaveBeenCalled()
    listener({ peepholePreviewSession: {} }, "session")
    expect(onChange).toHaveBeenCalledOnce()
    unsubscribe()
    expect(removeListener).toHaveBeenCalledWith(listener)
  })

  it("uses browser.storage.session and never browser.storage.local", async () => {
    const get = vi.fn().mockResolvedValue({
      peepholePreviewSession: {
        token: "session-token",
        expiresAt: "2099-01-01T00:00:00.000Z",
      },
    })
    const set = vi.fn().mockResolvedValue(undefined)
    const remove = vi.fn().mockResolvedValue(undefined)
    const local = {
      get: vi.fn(() => Promise.reject(new Error("local storage used"))),
      set: vi.fn(() => Promise.reject(new Error("local storage used"))),
      remove: vi.fn(() => Promise.reject(new Error("local storage used"))),
    }
    vi.stubGlobal("browser", {
      storage: { session: { get, set, remove }, local },
    })

    const session = await getStoredPreviewSession()
    await setStoredPreviewSession(session!)
    await clearStoredPreviewSession()

    expect(get).toHaveBeenCalledWith("peepholePreviewSession")
    expect(set).toHaveBeenCalledWith({ peepholePreviewSession: session })
    expect(remove).toHaveBeenCalledWith("peepholePreviewSession")
    expect(local.get).not.toHaveBeenCalled()
    expect(local.set).not.toHaveBeenCalled()
    expect(local.remove).not.toHaveBeenCalled()
  })
})
