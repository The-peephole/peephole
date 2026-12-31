import { readFileSync } from "node:fs"

/**
 * The package version, read **once at start-up** by the production server and
 * handed to the metrics composition as plain data. It lives in its own file so
 * that nothing on the scrape path imports the file system. Any problem yields
 * `undefined`, which is exposed as `unknown`.
 */
export function readPackageVersion(): string | undefined {
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
    )
    const version =
      parsed !== null && typeof parsed === "object"
        ? (parsed as { version?: unknown }).version
        : undefined
    return typeof version === "string" ? version : undefined
  } catch {
    return undefined
  }
}
