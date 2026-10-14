export interface StoredPreviewSession {
  token: string
  expiresAt: string
}

const STORAGE_KEY = "peepholePreviewSession"
export const PREVIEW_SESSION_EXPIRY_SKEW_MS = 5_000

export function isPreviewSessionUsable(
  session: StoredPreviewSession | null,
  now = Date.now(),
): boolean {
  const expiresAt = session ? Date.parse(session.expiresAt) : Number.NaN
  return (
    Boolean(session?.token) &&
    Number.isFinite(expiresAt) &&
    expiresAt > now + PREVIEW_SESSION_EXPIRY_SKEW_MS
  )
}

/** Observe the existing session store without exposing its values. */
export function subscribeToPreviewSessionChanges(
  onChange: () => void,
): () => void {
  if (typeof browser === "undefined" || !browser.storage?.onChanged) {
    return () => undefined
  }
  const listener = (changes: Record<string, unknown>, areaName: string) => {
    if (areaName === "session" && Object.hasOwn(changes, STORAGE_KEY)) {
      onChange()
    }
  }
  browser.storage.onChanged.addListener(listener)
  return () => browser.storage.onChanged.removeListener(listener)
}

export async function getStoredPreviewSession(): Promise<StoredPreviewSession | null> {
  const stored = await browser.storage.session.get(STORAGE_KEY)
  const value = stored[STORAGE_KEY]

  if (!isStoredPreviewSession(value)) return null
  return value
}

export async function setStoredPreviewSession(
  session: StoredPreviewSession,
): Promise<void> {
  if (!isStoredPreviewSession(session)) {
    throw new Error("Peephole returned an invalid session.")
  }
  await browser.storage.session.set({ [STORAGE_KEY]: session })
}

export async function clearStoredPreviewSession(): Promise<void> {
  await browser.storage.session.remove(STORAGE_KEY)
}

export function isStoredPreviewSession(
  value: unknown,
): value is StoredPreviewSession {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false
  }
  const candidate = value as Record<string, unknown>
  return (
    typeof candidate.token === "string" &&
    candidate.token.length > 0 &&
    candidate.token.length <= 4_096 &&
    typeof candidate.expiresAt === "string" &&
    Number.isFinite(Date.parse(candidate.expiresAt))
  )
}
