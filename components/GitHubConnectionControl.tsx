import { useEffect, useRef, useState } from "react"

import { GitHubConnectionError } from "../core/preview/githubConnection"
import {
  getStoredPreviewSession,
  isPreviewSessionUsable,
  PREVIEW_SESSION_EXPIRY_SKEW_MS,
  type StoredPreviewSession,
} from "../core/preview/sessionStorage"

interface GitHubConnectionControlProps {
  connectGitHub: (() => Promise<void>) | null
  getSession?: () => Promise<StoredPreviewSession | null>
  authenticationRevision?: number
  onSessionExpiry?: () => void
}

export function GitHubConnectionControl({
  connectGitHub,
  getSession = getStoredPreviewSession,
  authenticationRevision = 0,
  onSessionExpiry,
}: GitHubConnectionControlProps) {
  const [status, setStatus] = useState<
    "checking" | "connected" | "disconnected"
  >("checking")
  const [connecting, setConnecting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [refreshVersion, setRefreshVersion] = useState(0)
  const pending = useRef(false)
  const mounted = useRef(false)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  useEffect(() => {
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const check = async () => {
      try {
        const session = await getSession()
        if (!active) return
        const connected = isPreviewSessionUsable(session)
        setStatus(connected ? "connected" : "disconnected")
        if (connected) setError(null)
        if (connected && session) {
          timer = setTimeout(
            () => {
              if (!isPreviewSessionUsable(session)) onSessionExpiry?.()
              void check()
            },
            Math.min(
              Date.parse(session.expiresAt) -
                Date.now() -
                PREVIEW_SESSION_EXPIRY_SKEW_MS,
              60_000,
            ),
          )
        }
      } catch {
        if (active) setStatus("disconnected")
      }
    }
    void check()
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [getSession, authenticationRevision, refreshVersion, onSessionExpiry])

  const connect = async () => {
    if (!connectGitHub || pending.current || status === "checking") return
    pending.current = true
    setConnecting(true)
    setError(null)
    try {
      await connectGitHub()
      const session = await getSession()
      if (!isPreviewSessionUsable(session)) {
        throw new GitHubConnectionError(
          "GitHub sign-in did not create a valid session. Try again.",
        )
      }
      if (mounted.current) {
        setStatus("connected")
        setRefreshVersion((v) => v + 1)
      }
    } catch (failure) {
      if (mounted.current) {
        setStatus("disconnected")
        setError(
          failure instanceof GitHubConnectionError
            ? failure.message
            : "GitHub sign-in failed. Try again.",
        )
      }
    } finally {
      pending.current = false
      if (mounted.current) setConnecting(false)
    }
  }

  return (
    <div className="peephole__connection">
      {status === "connected" && !connecting ? (
        <span className="peephole__connection-state" role="status">
          GitHub connected
        </span>
      ) : (
        <button
          className="peephole__secondary"
          disabled={!connectGitHub || status === "checking" || connecting}
          onClick={() => void connect()}
          type="button"
        >
          {connecting
            ? "Connecting GitHub..."
            : status === "checking"
              ? "Checking GitHub connection..."
              : "Connect GitHub"}
        </button>
      )}
      {error && (
        <p className="peephole__connection-error" role="alert">
          {error}
        </p>
      )}
    </div>
  )
}
