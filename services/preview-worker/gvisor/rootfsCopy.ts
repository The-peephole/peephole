import { chmod, chown, lstat, mkdir, readdir, rm } from "node:fs/promises"
import path from "node:path"

import type { ProcessRunner } from "./processRunner"

/**
 * Produces the per-job private copy of the trusted base rootfs. The copy is the
 * guest's read-only root: it must reproduce the base image's intended
 * filesystem and security contract (file types, modes including
 * setuid/setgid/sticky bits, numeric owner and group of files AND directories,
 * extended attributes / ACLs, hard-link structure, symbolic links verbatim,
 * special files, sparseness). The top-level `dev` entry is omitted -- runsc
 * supplies /dev itself -- exactly as before.
 */
export interface RootfsCopier {
  copy(
    source: string,
    destination: string,
    options?: { signal?: AbortSignal },
  ): Promise<void>
}

export class RootfsCopyError extends Error {
  override readonly name = "RootfsCopyError"
}

/** Top-level entries of the base image that are never copied. */
const OMITTED_TOP_LEVEL_ENTRIES: ReadonlySet<string> = new Set(["dev"])
/** The base image has ~17 top-level entries; a huge list would mean a broken image. */
const MAX_TOP_LEVEL_ENTRIES = 256
const DEFAULT_COPY_TIMEOUT_MS = 120_000
const MAX_REPORTED_STDERR_CHARS = 200

export interface CpArchiveRootfsCopierOptions {
  /** The same injectable host-process seam every other host command uses. */
  processRunner: ProcessRunner
  cpBinaryPath?: string
  timeoutMs?: number
}

/**
 * `cp -a -t <destination> -- <absolute top-level entries>` in a separate
 * process: no shell, no globbing, every source argument is an absolute path
 * that follows `--`, so no entry name can be read as an option. The copy runs
 * outside the worker's JavaScript event loop (measured: the in-process
 * `fs.cp` saturates the Node main thread under concurrent allocations).
 *
 * Failure, timeout and cancellation never leave a partial copy behind: the
 * destination is removed before the error is rethrown, and the provisioner's
 * own error path additionally destroys the whole allocation.
 */
export class CpArchiveRootfsCopier implements RootfsCopier {
  private readonly processRunner: ProcessRunner
  private readonly cpBinaryPath: string
  private readonly timeoutMs: number

  constructor(options: CpArchiveRootfsCopierOptions) {
    this.processRunner = options.processRunner
    this.cpBinaryPath = options.cpBinaryPath ?? "cp"
    this.timeoutMs = options.timeoutMs ?? DEFAULT_COPY_TIMEOUT_MS
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1_000) {
      throw new RootfsCopyError("The rootfs copy timeout is invalid.")
    }
  }

  async copy(
    source: string,
    destination: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<void> {
    assertSafeAbsolutePath("source", source)
    assertSafeAbsolutePath("destination", destination)
    assertDisjoint(source, destination)
    options.signal?.throwIfAborted()

    const sourceStat = await lstat(source)
    if (!sourceStat.isDirectory()) {
      throw new RootfsCopyError("The base rootfs is not a directory.")
    }
    const entries = (await readdir(source))
      .filter((name) => !OMITTED_TOP_LEVEL_ENTRIES.has(name))
      .sort()
    if (entries.length === 0 || entries.length > MAX_TOP_LEVEL_ENTRIES) {
      throw new RootfsCopyError("The base rootfs has an unexpected layout.")
    }

    // Not recursive: an existing destination is refused, never merged into.
    await mkdir(destination, { mode: 0o700 })
    try {
      const result = await this.processRunner.run(
        this.cpBinaryPath,
        [
          "-a",
          "-t",
          destination,
          "--",
          ...entries.map((name) => path.join(source, name)),
        ],
        {
          timeoutMs: this.timeoutMs,
          signal: options.signal,
          env: {
            PATH: process.env.PATH ?? "/usr/sbin:/usr/bin:/sbin:/bin",
            LC_ALL: "C",
          },
        },
      )
      if (result.timedOut) {
        throw new RootfsCopyError(
          `The base rootfs copy exceeded ${String(this.timeoutMs)} ms.`,
        )
      }
      if (result.exitCode !== 0) {
        throw new RootfsCopyError(
          `The base rootfs copy failed (exit ${String(result.exitCode)}): ${firstLine(result.stderr)}`,
        )
      }
      const copied = (await readdir(destination)).sort()
      if (
        copied.length !== entries.length ||
        copied.some((name, index) => name !== entries[index])
      ) {
        throw new RootfsCopyError(
          "The base rootfs copy is incomplete (top-level entries differ).",
        )
      }
      // The destination directory itself is the copy's root: mode and owner as
      // in the base image (cp -a only handles the entries copied into it).
      await chmod(destination, sourceStat.mode & 0o7777)
      const destinationStat = await lstat(destination)
      if (
        destinationStat.uid !== sourceStat.uid ||
        destinationStat.gid !== sourceStat.gid
      ) {
        await chown(destination, sourceStat.uid, sourceStat.gid)
      }
    } catch (error) {
      try {
        await rm(destination, { recursive: true, force: true })
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          "The base rootfs copy failed and the partial copy could not be removed.",
          { cause: cleanupError },
        )
      }
      throw error
    }
  }
}

function assertSafeAbsolutePath(label: string, value: string): void {
  if (
    !path.isAbsolute(value) ||
    value.includes("\0") ||
    value.split(/[\\/]/).includes("..")
  ) {
    throw new RootfsCopyError(`The rootfs copy ${label} path is unsafe.`)
  }
}

function assertDisjoint(source: string, destination: string): void {
  const relative = path.relative(source, destination)
  const inverse = path.relative(destination, source)
  const inside = (value: string): boolean =>
    value === "" || (!value.startsWith("..") && !path.isAbsolute(value))
  if (inside(relative) || inside(inverse)) {
    throw new RootfsCopyError(
      "The rootfs copy source and destination must be disjoint.",
    )
  }
}

function firstLine(text: string): string {
  const line = text.split("\n").find((candidate) => candidate.trim() !== "")
  return (line ?? "no diagnostic output")
    .trim()
    .slice(0, MAX_REPORTED_STDERR_CHARS)
}
