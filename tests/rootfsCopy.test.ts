import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmod,
  chown,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { GVisorSandboxProvisioner } from "../services/preview-worker/gvisor/gvisorSandboxProvisioner"
import { NodeProcessRunner } from "../services/preview-worker/gvisor/nodeProcessRunner"
import type {
  ProcessRunOptions,
  ProcessRunResult,
  ProcessRunner,
} from "../services/preview-worker/gvisor/processRunner"
import {
  CpArchiveRootfsCopier,
  RootfsCopyError,
} from "../services/preview-worker/gvisor/rootfsCopy"
import { FakeSandboxDiskManager } from "./fakeSandboxDiskManager"
import { portableRootfsCopier } from "./support/portableRootfsCopier"

interface Call {
  command: string
  args: string[]
  options: ProcessRunOptions
}
type Behaviour = (call: Call) => Promise<ProcessRunResult>
const OK: ProcessRunResult = {
  exitCode: 0,
  timedOut: false,
  stdout: "",
  stderr: "",
}
class ScriptedRunner implements ProcessRunner {
  readonly calls: Call[] = []
  constructor(private readonly behaviour: Behaviour) {}
  async run(
    command: string,
    args: string[],
    options: ProcessRunOptions,
  ): Promise<ProcessRunResult> {
    const call = { command, args, options }
    this.calls.push(call)
    return this.behaviour(call)
  }
}
/** Stand-in for a successful `cp -a -t DEST -- SRC...`: creates every source entry's name. */
const copiesEntries: Behaviour = async (call) => {
  const destination = call.args[call.args.indexOf("-t") + 1] ?? ""
  const sources = call.args.slice(call.args.indexOf("--") + 1)
  for (const source of sources) {
    await mkdir(path.join(destination, path.basename(source)))
  }
  return OK
}

let temp: string
let base: string
let work: string
beforeEach(async () => {
  temp = await mkdtemp(path.join(os.tmpdir(), "peephole-rootfscopy-"))
  base = path.join(temp, "base")
  work = path.join(temp, "work")
  await mkdir(path.join(base, "usr"), { recursive: true })
  await mkdir(path.join(base, "etc"))
  await mkdir(path.join(base, "dev"))
  await writeFile(path.join(base, "dev", "ignored"), "x")
  await writeFile(path.join(base, "etc", "hostname"), "peephole")
  await mkdir(work)
})
afterEach(async () => {
  await rm(temp, { recursive: true, force: true })
})

describe("CpArchiveRootfsCopier argument construction (portable, no process is started)", () => {
  it("runs `cp -a -t <dest> -- <absolute entries>` without a shell and omits the top-level dev entry", async () => {
    const runner = new ScriptedRunner(copiesEntries)
    const destination = path.join(work, "rootfs")
    await new CpArchiveRootfsCopier({ processRunner: runner }).copy(
      base,
      destination,
    )

    expect(runner.calls).toHaveLength(1)
    const call = runner.calls[0]
    expect(call?.command).toBe("cp")
    expect(call?.args).toEqual([
      "-a",
      "-t",
      destination,
      "--",
      path.join(base, "etc"),
      path.join(base, "usr"),
    ])
    expect(call?.options.shell).toBeUndefined()
    expect(call?.options.timeoutMs).toBe(120_000)
    expect(call?.options.env?.LC_ALL).toBe("C")
    expect(Object.keys(call?.options.env ?? {}).sort()).toEqual([
      "LC_ALL",
      "PATH",
    ])
    expect((await readdir(destination)).sort()).toEqual(["etc", "usr"])
  })

  it("passes entry names that look like options, contain spaces, newlines, shell syntax or non-ASCII only as absolute paths after `--`", async () => {
    const names = [
      "-leading-dash",
      "--help",
      "with space",
      "semi;colon",
      "$(echo)",
      "`bt`",
      "uni-한글-é",
    ]
    for (const name of names) await mkdir(path.join(base, name))
    if (process.platform !== "win32") await mkdir(path.join(base, "new\nline"))
    const runner = new ScriptedRunner(copiesEntries)
    await new CpArchiveRootfsCopier({ processRunner: runner }).copy(
      base,
      path.join(work, "rootfs"),
    )
    const args = runner.calls[0]?.args ?? []
    const afterSeparator = args.slice(args.indexOf("--") + 1)
    expect(afterSeparator.length).toBeGreaterThanOrEqual(names.length + 2)
    for (const source of afterSeparator) {
      expect(path.isAbsolute(source)).toBe(true)
      expect(source.startsWith(base + path.sep)).toBe(true)
    }
    // nothing option-like appears before the separator except the fixed flags
    expect(args.slice(0, args.indexOf("--"))).toEqual([
      "-a",
      "-t",
      path.join(work, "rootfs"),
    ])
  })

  it("honours a custom binary and timeout, and refuses an unusable timeout", async () => {
    const runner = new ScriptedRunner(copiesEntries)
    await new CpArchiveRootfsCopier({
      processRunner: runner,
      cpBinaryPath: "/usr/bin/cp",
      timeoutMs: 30_000,
    }).copy(base, path.join(work, "rootfs"))
    expect(runner.calls[0]?.command).toBe("/usr/bin/cp")
    expect(runner.calls[0]?.options.timeoutMs).toBe(30_000)
    expect(
      () => new CpArchiveRootfsCopier({ processRunner: runner, timeoutMs: 10 }),
    ).toThrow(RootfsCopyError)
  })

  it("rejects unsafe or overlapping paths before creating anything or starting a process", async () => {
    const runner = new ScriptedRunner(copiesEntries)
    const copier = new CpArchiveRootfsCopier({ processRunner: runner })
    const cases: Array<[string, string]> = [
      ["relative-base", path.join(work, "a")],
      [base, "relative/destination"],
      [`${base}\0x`, path.join(work, "a")],
      [base, `${work}${path.sep}..${path.sep}escape`],
      [base, path.join(base, "inside")],
      [path.join(base, "usr"), base],
      [base, base],
    ]
    for (const [source, destination] of cases) {
      await expect(copier.copy(source, destination)).rejects.toBeInstanceOf(
        RootfsCopyError,
      )
    }
    expect(runner.calls).toHaveLength(0)
    expect(await readdir(work)).toEqual([])
  })

  it("refuses an existing destination without touching it or starting a process", async () => {
    const runner = new ScriptedRunner(copiesEntries)
    const destination = path.join(work, "rootfs")
    await mkdir(destination)
    await writeFile(path.join(destination, "keep"), "keep")
    await expect(
      new CpArchiveRootfsCopier({ processRunner: runner }).copy(
        base,
        destination,
      ),
    ).rejects.toThrow()
    expect(runner.calls).toHaveLength(0)
    expect(await readFile(path.join(destination, "keep"), "utf8")).toBe("keep")
  })

  it("refuses an empty or non-directory base", async () => {
    const runner = new ScriptedRunner(copiesEntries)
    const copier = new CpArchiveRootfsCopier({ processRunner: runner })
    const onlyDev = path.join(temp, "only-dev")
    await mkdir(path.join(onlyDev, "dev"), { recursive: true })
    await expect(copier.copy(onlyDev, path.join(work, "a"))).rejects.toThrow(
      /unexpected layout/,
    )
    const file = path.join(temp, "file")
    await writeFile(file, "x")
    await expect(copier.copy(file, path.join(work, "b"))).rejects.toThrow(
      /not a directory/,
    )
    expect(runner.calls).toHaveLength(0)
  })
})

describe("CpArchiveRootfsCopier failure, timeout and cancellation (no partial copy survives)", () => {
  const partial: Behaviour = async (call) => {
    const destination = call.args[call.args.indexOf("-t") + 1] ?? ""
    await mkdir(path.join(destination, "usr"))
    await writeFile(path.join(destination, "usr", "half-copied"), "x")
    return { ...OK, exitCode: 1, stderr: "cp: boom\nsecond line stays out\n" }
  }

  it("removes the partial copy and reports only the exit code and the first diagnostic line when cp fails", async () => {
    const destination = path.join(work, "rootfs")
    const error = await new CpArchiveRootfsCopier({
      processRunner: new ScriptedRunner(partial),
    })
      .copy(base, destination)
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(RootfsCopyError)
    expect((error as Error).message).toContain("exit 1")
    expect((error as Error).message).toContain("cp: boom")
    expect((error as Error).message).not.toContain("second line")
    await expect(lstat(destination)).rejects.toThrow()
  })

  it("removes the partial copy on timeout", async () => {
    const destination = path.join(work, "rootfs")
    const runner = new ScriptedRunner(async (call) => {
      await partial(call)
      return { ...OK, exitCode: null, timedOut: true }
    })
    await expect(
      new CpArchiveRootfsCopier({ processRunner: runner }).copy(
        base,
        destination,
      ),
    ).rejects.toThrow(/exceeded/)
    await expect(lstat(destination)).rejects.toThrow()
  })

  it("removes the partial copy and propagates the reason when the runner is cancelled", async () => {
    const destination = path.join(work, "rootfs")
    const reason = new Error("cancelled by the caller")
    const runner = new ScriptedRunner(async (call) => {
      await partial(call)
      throw reason
    })
    await expect(
      new CpArchiveRootfsCopier({ processRunner: runner }).copy(
        base,
        destination,
      ),
    ).rejects.toBe(reason)
    await expect(lstat(destination)).rejects.toThrow()
  })

  it("does not even create the destination when the signal is already aborted", async () => {
    const runner = new ScriptedRunner(copiesEntries)
    const destination = path.join(work, "rootfs")
    const controller = new AbortController()
    controller.abort(new Error("stop"))
    await expect(
      new CpArchiveRootfsCopier({ processRunner: runner }).copy(
        base,
        destination,
        {
          signal: controller.signal,
        },
      ),
    ).rejects.toThrow("stop")
    expect(runner.calls).toHaveLength(0)
    await expect(lstat(destination)).rejects.toThrow()
  })

  it("treats a copy that succeeded but lost a top-level entry as a failure and removes it", async () => {
    const destination = path.join(work, "rootfs")
    const runner = new ScriptedRunner(async (call) => {
      const target = call.args[call.args.indexOf("-t") + 1] ?? ""
      await mkdir(path.join(target, "usr"))
      return OK
    })
    await expect(
      new CpArchiveRootfsCopier({ processRunner: runner }).copy(
        base,
        destination,
      ),
    ).rejects.toThrow(/incomplete/)
    await expect(lstat(destination)).rejects.toThrow()
  })

  it.skipIf(process.platform === "win32")(
    "gives the copy root the base root's mode",
    async () => {
      await chmod(base, 0o750)
      const destination = path.join(work, "rootfs")
      await new CpArchiveRootfsCopier({
        processRunner: new ScriptedRunner(copiesEntries),
      }).copy(base, destination)
      expect((await stat(destination)).mode & 0o7777).toBe(0o750)
    },
  )
})

describe("GVisorSandboxProvisioner uses the copier and cleans the allocation on failure", () => {
  it("wires `cp -a` through the injected process runner by default", async () => {
    const bundles = path.join(temp, "bundles")
    await mkdir(bundles)
    const seen: Call[] = []
    const runner = new ScriptedRunner(async (call) => {
      if (call.command === "cp") {
        seen.push(call)
        await portableRootfsCopier
          .copy(base, call.args[call.args.indexOf("-t") + 1] ?? "")
          .catch(() => undefined)
      }
      return OK
    })
    const disk = new FakeSandboxDiskManager(bundles)
    const provisioner = new GVisorSandboxProvisioner({
      baseRootfsImage: base,
      bundlesRootDir: bundles,
      processRunner: runner,
      diskManager: disk,
    })
    // The scripted runner cannot create the destination (the copier mkdirs it first); a
    // failing post-check is the expected result here: it proves the default wiring only.
    await provisioner.allocate("job-wiring").catch(() => undefined)
    expect(seen).toHaveLength(1)
    expect(seen[0]?.args.slice(0, 2)).toEqual(["-a", "-t"])
    expect(seen[0]?.args[2]?.endsWith(`${path.sep}rootfs`)).toBe(true)
  })

  it("destroys the whole allocation when the copy fails, leaving no bundle behind", async () => {
    const bundles = path.join(temp, "bundles")
    await mkdir(bundles)
    const disk = new FakeSandboxDiskManager(bundles)
    const provisioner = new GVisorSandboxProvisioner({
      baseRootfsImage: base,
      bundlesRootDir: bundles,
      diskManager: disk,
      rootfsCopier: {
        copy: async (_source, destination) => {
          await mkdir(destination)
          throw new RootfsCopyError("simulated copy failure")
        },
      },
    })
    await expect(provisioner.allocate("job-copy-fails")).rejects.toThrow(
      "simulated copy failure",
    )
    expect(disk.destroyed).toHaveLength(1)
    expect(await readdir(bundles)).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// Real `cp -a` on Linux: fidelity against the source tree. Ownership / ACL /
// xattr fidelity needs root and is verified by the opt-in real-gVisor suites and
// the P2B evidence; this test covers everything a non-root CI user can create.
// ---------------------------------------------------------------------------
async function digest(
  root: string,
): Promise<{ lines: string[]; links: string[][] }> {
  const lines: string[] = []
  const inodes = new Map<string, string[]>()
  const walk = async (current: string, relative: string): Promise<void> => {
    const st = await lstat(current)
    const type = st.isDirectory()
      ? "d"
      : st.isSymbolicLink()
        ? "l"
        : st.isFile()
          ? "f"
          : st.isFIFO()
            ? "p"
            : "o"
    let detail = ""
    if (st.isSymbolicLink()) detail = await readlink(current)
    else if (st.isFile()) {
      detail = `${String(st.size)}:${createHash("sha256")
        .update(await readFile(current))
        .digest("hex")}`
      const group = inodes.get(String(st.ino)) ?? []
      group.push(relative)
      inodes.set(String(st.ino), group)
    }
    lines.push(
      `${relative || "."}\t${type}\t${(st.mode & 0o7777).toString(8)}\t${String(st.uid)}\t${String(st.gid)}\t${detail}`,
    )
    if (st.isDirectory()) {
      for (const name of (await readdir(current)).sort()) {
        if (relative === "" && name === "dev") continue
        await walk(
          path.join(current, name),
          relative ? `${relative}/${name}` : name,
        )
      }
    }
  }
  await walk(root, "")
  return {
    lines,
    links: [...inodes.values()]
      .filter((g) => g.length > 1)
      .map((g) => g.sort())
      .sort(),
  }
}

describe.skipIf(process.platform !== "linux")(
  "CpArchiveRootfsCopier with the real cp -a (Linux)",
  () => {
    it("reproduces modes (setuid/setgid/sticky), symlinks, hard links, FIFOs, odd names and content exactly, and omits dev", async () => {
      const tree = path.join(temp, "tree")
      await mkdir(path.join(tree, "d", "sub"), { recursive: true })
      await mkdir(path.join(tree, "dev"))
      await writeFile(path.join(tree, "dev", "dropped"), "x")
      const files: Array<[string, number]> = [
        ["d/plain", 0o644],
        ["d/exec", 0o755],
        ["d/setuid", 0o4755],
        ["d/setgid", 0o2755],
        ["d/sticky", 0o1644],
        // mode 000 is unreadable for a non-root user (the copy would rightly fail); root-only below
        ...(process.getuid?.() === 0
          ? ([["d/mode-zero", 0o000]] as Array<[string, number]>)
          : []),
        ["d/-leading-dash", 0o644],
        ["d/with space", 0o600],
        ["d/uni-한글-é", 0o640],
      ]
      for (const [name, mode] of files) {
        await writeFile(path.join(tree, name), `content:${name}`)
        await chmod(path.join(tree, name), mode)
      }
      await mkdir(path.join(tree, "d", "dir-ro"))
      await chmod(path.join(tree, "d", "dir-ro"), 0o500)
      await mkdir(path.join(tree, "d", "dir-sticky"))
      await chmod(path.join(tree, "d", "dir-sticky"), 0o1777)
      await symlink("plain", path.join(tree, "d", "sym-rel"))
      await symlink("/etc/passwd", path.join(tree, "d", "sym-abs"))
      await symlink("nowhere", path.join(tree, "d", "sym-dangling"))
      await link(
        path.join(tree, "d", "plain"),
        path.join(tree, "d", "hardlink-a"),
      )
      await link(
        path.join(tree, "d", "plain"),
        path.join(tree, "d", "sub", "hardlink-b"),
      )
      execFileSync("mkfifo", [path.join(tree, "d", "fifo")])
      await writeFile(path.join(tree, "d", "empty"), "")

      const before = await digest(tree)
      const destination = path.join(work, "rootfs")
      try {
        await new CpArchiveRootfsCopier({
          processRunner: new NodeProcessRunner(),
        }).copy(tree, destination)
        const after = await digest(destination)
        expect(after.lines).toEqual(before.lines)
        expect(after.links).toEqual(before.links)
        expect(before.links).toEqual([
          ["d/hardlink-a", "d/plain", "d/sub/hardlink-b"],
        ])
        await expect(lstat(path.join(destination, "dev"))).rejects.toThrow()
        expect(
          (await lstat(path.join(destination, "d", "fifo"))).isFIFO(),
        ).toBe(true)
      } finally {
        await chmod(path.join(tree, "d", "dir-ro"), 0o700)
        await chmod(path.join(destination, "d", "dir-ro"), 0o700).catch(
          () => undefined,
        )
      }
    })

    it("fails closed and removes the destination when a source entry is unreadable by the copy", async () => {
      if (process.getuid?.() === 0) return // root can read anything; the failure path is covered by the scripted runner above
      const tree = path.join(temp, "tree-unreadable")
      await mkdir(path.join(tree, "d"), { recursive: true })
      await writeFile(path.join(tree, "d", "secret"), "x")
      await chmod(path.join(tree, "d", "secret"), 0o000)
      const destination = path.join(work, "rootfs")
      await expect(
        new CpArchiveRootfsCopier({
          processRunner: new NodeProcessRunner(),
        }).copy(tree, destination),
      ).rejects.toBeInstanceOf(RootfsCopyError)
      await expect(lstat(destination)).rejects.toThrow()
      await chmod(path.join(tree, "d", "secret"), 0o600)
    })
  },
)

// Properties the previous in-process fs.cp copy lost; they need root to create.
describe.skipIf(process.platform !== "linux" || process.getuid?.() !== 0)(
  "CpArchiveRootfsCopier with the real cp -a as root (ownership, devices, sparse files)",
  () => {
    it("preserves directory and file ownership, device nodes, sparse files and timestamps", async () => {
      const tree = path.join(temp, "tree-root")
      await mkdir(path.join(tree, "var", "local"), { recursive: true })
      await mkdir(path.join(tree, "var", "apt-partial"))
      await chown(path.join(tree, "var", "local"), 0, 50)
      await chmod(path.join(tree, "var", "local"), 0o2775)
      await chown(path.join(tree, "var", "apt-partial"), 42, 0)
      await chmod(path.join(tree, "var", "apt-partial"), 0o700)
      await writeFile(path.join(tree, "var", "owned"), "x")
      await chown(path.join(tree, "var", "owned"), 42, 7)
      execFileSync("mknod", [
        path.join(tree, "var", "null-node"),
        "c",
        "1",
        "3",
      ])
      const sparse = path.join(tree, "var", "sparse")
      execFileSync("truncate", ["-s", "20M", sparse])
      const destination = path.join(work, "rootfs")
      await new CpArchiveRootfsCopier({
        processRunner: new NodeProcessRunner(),
      }).copy(tree, destination)

      const owner = async (p: string): Promise<string> => {
        const st = await lstat(p)
        return `${String(st.uid)}:${String(st.gid)} ${(st.mode & 0o7777).toString(8)}`
      }
      expect(await owner(path.join(destination, "var", "local"))).toBe(
        "0:50 2775",
      )
      expect(await owner(path.join(destination, "var", "apt-partial"))).toBe(
        "42:0 700",
      )
      expect(await owner(path.join(destination, "var", "owned"))).toBe(
        await owner(path.join(tree, "var", "owned")),
      )
      const node = await lstat(path.join(destination, "var", "null-node"))
      expect(node.isCharacterDevice()).toBe(true)
      expect(node.rdev).toBe(
        (await lstat(path.join(tree, "var", "null-node"))).rdev,
      )
      const copiedSparse = await lstat(path.join(destination, "var", "sparse"))
      expect(copiedSparse.size).toBe(20 * 1024 * 1024)
      expect(copiedSparse.blocks * 512).toBeLessThan(1024 * 1024) // holes kept, not 20 MiB of zeros
      expect((await lstat(path.join(destination, "var"))).mtimeMs).toBe(
        (await lstat(path.join(tree, "var"))).mtimeMs,
      )
    })
  },
)
