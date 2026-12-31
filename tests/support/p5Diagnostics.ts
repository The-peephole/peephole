/**
 * Read-only diagnostics of the P5 real runs. Everything here only reads: directory listings, marker files
 * (their fields are paths and a byte count, no credentials), /proc/self/mountinfo, losetup, runsc list and
 * the server's own output (stderr already redacted by the spawn helper). Nothing is removed or changed.
 */
import { execFileSync } from "node:child_process"
import { readFile, readdir, stat } from "node:fs/promises"
import path from "node:path"

import {
  diagnosticMetricLines,
  readHostTruth,
  type HostTruth,
} from "./p5RealHarness"

const NL = String.fromCharCode(10)

export type DiagnosticSink = (line: string) => void

export const stdoutSink: DiagnosticSink = (line) => {
  process.stdout.write(`[p5-pilot-diag] ${line}${NL}`)
}

/** Output of a command, or the reason it could not be read. Never throws. */
function command(file: string, args: readonly string[]): string[] {
  try {
    return execFileSync(file, [...args], { timeout: 15_000 })
      .toString()
      .split(NL)
      .slice(0, 120)
  } catch (error) {
    return [`FAILED ${(error as Error).message.slice(0, 160)}`]
  }
}

export interface BundleFacts {
  readonly name: string
  readonly mtime: string | null
  readonly ctime: string | null
  readonly uid: number | null
  readonly mode: string | null
  readonly entries: readonly string[]
  readonly marker: Readonly<Record<string, unknown>> | null
  readonly markerError: string | null
}

/** One bundle, retired or temporary directory: names and times, its top-level entries and its marker (when it has one). */
export async function bundleFacts(
  bundlesDir: string,
  name: string,
): Promise<BundleFacts> {
  const dir = path.join(bundlesDir, name)
  let mtime: string | null = null
  let ctime: string | null = null
  let uid: number | null = null
  let mode: string | null = null
  try {
    const stats = await stat(dir)
    mtime = stats.mtime.toISOString()
    ctime = stats.ctime.toISOString()
    uid = stats.uid
    mode = (stats.mode & 0o7777).toString(8)
  } catch {
    // vanished while reading: reported as nulls
  }
  let entries: string[]
  try {
    entries = (await readdir(dir)).slice(0, 40)
  } catch {
    entries = []
  }
  let marker: Record<string, unknown> | null = null
  let markerError: string | null = null
  try {
    const parsed = JSON.parse(
      await readFile(path.join(dir, ".peephole-sandbox.json"), "utf8"),
    ) as Record<string, unknown>
    // fixed fields only: ids, paths and a byte count
    marker = {
      version: parsed.version,
      allocationId: parsed.allocationId,
      bundlePath: parsed.bundlePath,
      imagePath: parsed.imagePath,
      mountpoint: parsed.mountpoint,
      reservedOutsideBytes: parsed.reservedOutsideBytes,
    }
  } catch (error) {
    markerError = (error as Error).message.slice(0, 120)
  }
  return { name, mtime, ctime, uid, mode, entries, marker, markerError }
}

export interface DiagnosticInput {
  readonly tag: string
  readonly reasons: readonly string[]
  readonly bundlesDir: string
  readonly leaseDir: string
  readonly runscRoot: string
  readonly stdoutLines: readonly string[]
  readonly stderrLines: readonly string[]
  readonly exit: { code: number | null; signal: string | null } | null
  readonly metricsText: string | null
  readonly metricsAtIso: string
  readonly sink?: DiagnosticSink
}

/** Writes everything worth keeping about a residue or a failed start, before anything is stopped, removed or released. */
export async function writeDiagnostics(input: DiagnosticInput): Promise<void> {
  const out = input.sink ?? stdoutSink
  const tag = input.tag
  out(`${tag} reasons ${JSON.stringify(input.reasons)}`)
  out(`${tag} exit ${JSON.stringify(input.exit)}`)
  for (const line of input.stdoutLines.slice(-500))
    out(`${tag} stdout ${line.slice(0, 500)}`)
  for (const line of input.stderrLines.slice(-300)) out(`${tag} stderr ${line}`)
  let names: string[] = []
  try {
    names = await readdir(input.bundlesDir)
  } catch {
    out(`${tag} bundlesDir unreadable`)
  }
  for (const name of names.filter(
    (n) => n.startsWith("peephole-") || n.startsWith(".peephole-"),
  ))
    out(
      `${tag} bundle ${JSON.stringify(await bundleFacts(input.bundlesDir, name))}`,
    )
  const truth = await readHostTruth(input.bundlesDir, input.leaseDir)
  out(`${tag} truth ${JSON.stringify(truth)}`)
  for (const line of command("find", [
    input.leaseDir,
    "-maxdepth",
    "2",
    "-printf",
    "%y %m %u %TT %p" + NL,
  ]))
    out(`${tag} lease ${line}`)
  for (const line of command("findmnt", ["-rn", "-o", "TARGET,FSTYPE,SOURCE"]))
    out(`${tag} mount ${line}`)
  for (const line of command("losetup", ["-a"])) out(`${tag} loop ${line}`)
  for (const line of command("runsc", [
    "--root",
    input.runscRoot,
    "list",
    "--format",
    "json",
  ]))
    out(`${tag} runsc ${line}`)
  out(`${tag} metrics at ${input.metricsAtIso}`)
  for (const line of diagnosticMetricLines(input.metricsText))
    out(`${tag} metric ${line}`)
}

export interface NaturalObservation {
  readonly firstSeenClean: boolean
  readonly secondsToClean: number | null
  readonly timeline: ReadonlyArray<{
    t: number
    bundles: number | null
    retired: number | null
    allocating: number | null
  }>
}

/**
 * Watches, without adding any load and without touching anything, whether the server's own cleanup or its
 * periodic reaper removes what was left, and when. Samples the directories every second.
 */
export async function observeNaturalCleanup(
  bundlesDir: string,
  leaseDir: string,
  seconds: number,
  isClean: (truth: HostTruth | null) => boolean,
  sleepMs: (ms: number) => Promise<void>,
): Promise<NaturalObservation> {
  const timeline: Array<{
    t: number
    bundles: number | null
    retired: number | null
    allocating: number | null
  }> = []
  const start = Date.now()
  for (let i = 0; i < seconds; i += 1) {
    const truth = await readHostTruth(bundlesDir, leaseDir)
    timeline.push({
      t: Math.round((Date.now() - start) / 1000),
      bundles: truth?.bundles ?? null,
      retired: truth?.retired ?? null,
      allocating: truth?.allocating ?? null,
    })
    if (isClean(truth))
      return {
        firstSeenClean: true,
        secondsToClean: Math.round((Date.now() - start) / 1000),
        timeline,
      }
    await sleepMs(1_000)
  }
  return { firstSeenClean: false, secondsToClean: null, timeline }
}
