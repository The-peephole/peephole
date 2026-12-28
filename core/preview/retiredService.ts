import { clearStoredPreviewSession } from "./sessionStorage"

/**
 * SEC-01: a build whose preview service is retired never talks to a Peephole
 * server, so any access session left in `browser.storage.session` by an older
 * version is dead weight that must not stay around to be misused or displayed
 * as "connected". This removes exactly the one session key and nothing else;
 * the user's other extension state is untouched. Failures are swallowed
 * because there is nothing else to do with them.
 */
export async function clearSessionForRetiredService(
  clear: () => Promise<void> = clearStoredPreviewSession,
): Promise<void> {
  try {
    await clear()
  } catch {
    // Storage may be unavailable; the session also disappears when the
    // browser session ends.
  }
}
