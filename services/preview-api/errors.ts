import type { PreviewApiErrorCode } from "../../types/preview"

export type { PreviewApiErrorCode } from "../../types/preview"

export class PreviewControlError extends Error {
  constructor(
    readonly code: PreviewApiErrorCode,
    message: string,
    readonly status: number,
    readonly retryAfterSeconds: number | null = null,
  ) {
    super(message)
    this.name = "PreviewControlError"
  }
}

/**
 * The queue lease this worker attempt relied on is no longer held (another attempt leased the row, it was
 * acknowledged, released or cancelled, or it expired on the database clock). Thrown by a fenced state change
 * BEFORE anything is written. It is not an API error: it never reaches a client, the worker stops quietly.
 */
export class LeaseLostError extends Error {
  constructor() {
    super("The queue lease of this job attempt is no longer held.")
    this.name = "LeaseLostError"
  }
}

export function isLeaseLost(error: unknown): error is LeaseLostError {
  return error instanceof LeaseLostError
}
