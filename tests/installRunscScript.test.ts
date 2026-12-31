import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

const SCRIPT = path.resolve("scripts/gvisor/install-runsc.sh")
const toolsAvailable =
  process.platform !== "win32" &&
  ["bash", "tar", "bzip2", "sha512sum", "sha256sum", "find", "diff"].every(
    (tool) => spawnSync("which", [tool]).status === 0,
  )

function run(args: string[], env: Record<string, string> = {}) {
  const result = spawnSync("bash", [SCRIPT, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  })
  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout,
    stderr: result.stderr,
    out: `${result.stdout}${result.stderr}`,
    // which fixture and which invocation this was, for a failing assertion
    label: `args=${args.join(" ")} tarball=${path.basename(env.GVISOR_TARBALL ?? "-")}`,
  }
}

type RunResult = ReturnType<typeof run>

/** Fails with status, signal, fixture, stdout and stderr in the message. */
function expectSuccess(result: RunResult) {
  expect(
    result.status,
    [
      `exit status ${String(result.status)}, signal ${String(result.signal)}`,
      result.label,
      `stdout: ${result.stdout}`,
      `stderr: ${result.stderr}`,
    ].join("\n"),
  ).toBe(0)
}

async function sha512(file: string): Promise<string> {
  return createHash("sha512")
    .update(await readFile(file))
    .digest("hex")
}

const exists = (p: string) =>
  lstat(p).then(
    () => true,
    () => false,
  )

describe.skipIf(!toolsAvailable)(
  "install-runsc.sh (local fixtures, no network)",
  () => {
    const V1 = "20260101.0"
    const V2 = "20260202.0"
    let work: string
    let v1: { file: string; sha: string }
    let v2: { file: string; sha: string }
    let missingHelpers: string
    let traversal: string
    let withSymlink: string
    let wrongVersion: string
    let slowSecondLine: string
    let failingAfterVersionLine: string

    const tar = (name: string, dir: string, extra: string[] = []) => {
      const out = path.join(work, name)
      const result = spawnSync("tar", ["-cjf", out, ...extra, "-C", dir, "."])
      if (result.status !== 0) throw new Error(String(result.stderr))
      return out
    }
    const fakeRunsc = (version: string) =>
      `#!/bin/sh\necho "runsc version release-${version}"\necho "spec: 1.2.1"\n`

    const makeTree = async (name: string, version: string, helpers = true) => {
      const dir = path.join(work, name)
      await mkdir(path.join(dir, "gvisor-bin"), { recursive: true })
      await writeFile(path.join(dir, "runsc"), fakeRunsc(version), {
        mode: 0o755,
      })
      await writeFile(
        path.join(dir, "containerd-shim-runsc-v1"),
        "#!/bin/sh\n",
        { mode: 0o755 },
      )
      if (helpers) {
        for (const helper of ["gvisor_sentry", "runsc-netgofer"]) {
          await writeFile(path.join(dir, "gvisor-bin", helper), "#!/bin/sh\n", {
            mode: 0o755,
          })
        }
      } else {
        await rm(path.join(dir, "gvisor-bin"), { recursive: true })
      }
      return dir
    }

    beforeAll(async () => {
      work = await mkdtemp(path.join(os.tmpdir(), "peephole-runsc-"))
      const f1 = tar("v1.tar.bz2", await makeTree("v1", V1))
      v1 = { file: f1, sha: await sha512(f1) }
      const f2 = tar("v2.tar.bz2", await makeTree("v2", V2))
      v2 = { file: f2, sha: await sha512(f2) }
      missingHelpers = tar(
        "nohelpers.tar.bz2",
        await makeTree("nohelpers", V1, false),
      )
      traversal = tar("traversal.tar.bz2", await makeTree("traversal", V1), [
        "--transform",
        "s,^\\./runsc$,../escaped,",
      ])
      const linked = await makeTree("linked", V1)
      await symlink("/etc/passwd", path.join(linked, "gvisor-bin", "evil"))
      withSymlink = tar("symlink.tar.bz2", linked)
      wrongVersion = tar("wrong.tar.bz2", await makeTree("wrong", "19990101.0"))
      // Prints the release line, then keeps running: a reader that stops after
      // the first line (`| head -n 1`) is gone before the second line is
      // written, so runsc dies of SIGPIPE. Deterministic, not a timing guess.
      const slow = await makeTree("slow", V1)
      await writeFile(
        path.join(slow, "runsc"),
        `#!/bin/sh
echo "runsc version release-${V1}"
sleep 0.4
echo "spec: 1.2.1"
`,
        { mode: 0o755 },
      )
      slowSecondLine = tar("slow.tar.bz2", slow)
      // Right release line, but runsc itself fails: must never count as valid.
      const failing = await makeTree("failing", V1)
      await writeFile(
        path.join(failing, "runsc"),
        `#!/bin/sh
echo "runsc version release-${V1}"
exit 3
`,
        { mode: 0o755 },
      )
      failingAfterVersionLine = tar("failing.tar.bz2", failing)
    })

    afterAll(async () => {
      await rm(work, { recursive: true, force: true })
    })

    const freshPrefix = () => mkdtemp(path.join(work, "prefix-"))
    const install = (
      prefix: string,
      archive: { file: string; sha: string },
      release = V1,
      extra: string[] = [],
      env: Record<string, string> = {},
    ) =>
      run(
        [
          "--release",
          release,
          "--prefix",
          prefix,
          "--sha512",
          archive.sha,
          ...extra,
        ],
        { GVISOR_TARBALL: archive.file, ...env },
      )
    const dirOf = (prefix: string, release = V1) =>
      path.join(prefix, "lib/gvisor", release)
    const stages = async (prefix: string) =>
      (await readdir(path.join(prefix, "lib/gvisor"))).filter((n) =>
        n.startsWith(".stage"),
      )
    const runVersion = (prefix: string) =>
      spawnSync(path.join(prefix, "bin/runsc"), ["--version"], {
        encoding: "utf8",
      }).stdout

    it("installs the binaries and keeps the helper directory next to runsc", async () => {
      const prefix = await freshPrefix()
      expectSuccess(install(prefix, v1))
      const dir = dirOf(prefix)
      expect((await readdir(path.join(dir, "gvisor-bin"))).sort()).toEqual([
        "gvisor_sentry",
        "runsc-netgofer",
      ])
      expect(await readlink(path.join(prefix, "bin/runsc"))).toBe(
        path.join(dir, "runsc"),
      )
      expect(
        await readlink(path.join(prefix, "bin/containerd-shim-runsc-v1")),
      ).toBe(path.join(dir, "containerd-shim-runsc-v1"))
      expect(runVersion(prefix)).toContain(`release-${V1}`)
      expect(await stages(prefix)).toEqual([])
    })

    it("is a no-op only when the installation is intact", async () => {
      const prefix = await freshPrefix()
      expectSuccess(install(prefix, v1))
      const again = install(prefix, v1)
      expectSuccess(again)
      expect(again.out).toContain("already installed and verified")
    })

    it("does not skip a damaged installation: changed, missing, extra or non-executable files", async () => {
      const damages: Array<[string, (dir: string) => Promise<void>]> = [
        [
          "changed helper",
          (dir) =>
            writeFile(
              path.join(dir, "gvisor-bin/gvisor_sentry"),
              "#!/bin/sh\necho tampered\n",
            ),
        ],
        [
          "missing helper",
          (dir) => rm(path.join(dir, "gvisor-bin/runsc-netgofer")),
        ],
        [
          "extra executable helper",
          (dir) =>
            writeFile(path.join(dir, "gvisor-bin/extra"), "#!/bin/sh\n", {
              mode: 0o755,
            }),
        ],
        [
          "stray top-level file",
          (dir) => writeFile(path.join(dir, "stray.txt"), "x"),
        ],
        [
          "runsc not executable",
          (dir) => chmod(path.join(dir, "runsc"), 0o644),
        ],
        ["manifest removed", (dir) => rm(path.join(dir, ".manifest.sha256"))],
        [
          "runsc reports another version",
          (dir) =>
            writeFile(path.join(dir, "runsc"), fakeRunsc("19990101.0"), {
              mode: 0o755,
            }),
        ],
      ]
      for (const [label, damage] of damages) {
        const prefix = await freshPrefix()
        expectSuccess(install(prefix, v1))
        await damage(dirOf(prefix))
        const refused = install(prefix, v1)
        expect(refused.status, label).not.toBe(0)
        expect(refused.out, label).toContain("damaged or incomplete")
        expect(refused.out, label).not.toContain("nothing to do")
        // --force repairs it, and then it is a verified no-op again
        const repaired = install(prefix, v1, V1, ["--force"])
        expect(repaired.status, label).toBe(0)
        expect(install(prefix, v1).out, label).toContain(
          "already installed and verified",
        )
        expect(runVersion(prefix), label).toContain(`release-${V1}`)
      }
    })

    it("does not treat a wrong link target as installed", async () => {
      const prefix = await freshPrefix()
      expectSuccess(install(prefix, v1))
      const shim = path.join(prefix, "bin/containerd-shim-runsc-v1")
      await rm(shim)
      await symlink("/usr/bin/true", shim)
      const refused = install(prefix, v1)
      expect(refused.status).not.toBe(0)
      expect(refused.out).toContain("--force")
      expect(await readlink(shim)).toBe("/usr/bin/true")
      expectSuccess(install(prefix, v1, V1, ["--force"]))
      expect(await readlink(shim)).toBe(
        path.join(dirOf(prefix), "containerd-shim-runsc-v1"),
      )
    })

    it("re-activates an intact release directory without needing the archive", async () => {
      const prefix = await freshPrefix()
      expectSuccess(install(prefix, v1))
      await rm(path.join(prefix, "bin/runsc"))
      await rm(path.join(prefix, "bin/containerd-shim-runsc-v1"))
      const result = run(["--release", V1, "--prefix", prefix], {
        GVISOR_BASE_URL: "https://invalid.example.test/never-used",
      })
      expectSuccess(result)
      expect(result.out).toContain("Activated the verified installation")
      expect(runVersion(prefix)).toContain(`release-${V1}`)
    })

    it("refuses an archive whose runsc is not the requested release", async () => {
      const prefix = await freshPrefix()
      const result = install(prefix, {
        file: wrongVersion,
        sha: await sha512(wrongVersion),
      })
      expect(result.status).not.toBe(0)
      expect(result.out).toContain(`not release-${V1}`)
      expect(await exists(dirOf(prefix))).toBe(false)
      expect(await exists(path.join(prefix, "bin/runsc"))).toBe(false)
      expect(await stages(prefix)).toEqual([])
    })

    it("installs and re-verifies a runsc that writes its version output slowly (no SIGPIPE from a first-line reader)", async () => {
      const prefix = await freshPrefix()
      const archive = {
        file: slowSecondLine,
        sha: await sha512(slowSecondLine),
      }
      expectSuccess(install(prefix, archive))
      const again = install(prefix, archive)
      expectSuccess(again)
      expect(again.out).toContain("already installed and verified")
      expect(runVersion(prefix)).toContain(`release-${V1}`)
    })

    it("still refuses a runsc that prints the right release line but exits non-zero", async () => {
      const prefix = await freshPrefix()
      const result = install(prefix, {
        file: failingAfterVersionLine,
        sha: await sha512(failingAfterVersionLine),
      })
      expect(result.status).not.toBe(0)
      expect(result.out).toContain("does not run")
      expect(await exists(dirOf(prefix))).toBe(false)
      expect(await stages(prefix)).toEqual([])
    })

    it("refuses a checksum mismatch and installs nothing", async () => {
      const prefix = await freshPrefix()
      const result = install(prefix, { file: v1.file, sha: "0".repeat(128) })
      expect(result.status).not.toBe(0)
      expect(result.out).toContain("SHA-512 mismatch")
      expect(await exists(path.join(prefix, "bin/runsc"))).toBe(false)
      expect(await exists(dirOf(prefix))).toBe(false)
      expect(await stages(prefix)).toEqual([])
    })

    it("requires a checksum for a local archive", async () => {
      const prefix = await freshPrefix()
      const result = run(["--release", V1, "--prefix", prefix], {
        GVISOR_TARBALL: v1.file,
      })
      expect(result.status).not.toBe(0)
      expect(result.out).toContain("requires --sha512")
    })

    it("refuses an archive with a path outside the target", async () => {
      const prefix = await freshPrefix()
      const result = install(prefix, {
        file: traversal,
        sha: await sha512(traversal),
      })
      expect(result.status).not.toBe(0)
      expect(result.out).toContain("unsafe archive member name")
      expect(await exists(path.join(work, "escaped"))).toBe(false)
      expect(await exists(path.join(prefix, "bin/runsc"))).toBe(false)
    })

    it("refuses an archive that contains a symbolic link", async () => {
      const prefix = await freshPrefix()
      const result = install(prefix, {
        file: withSymlink,
        sha: await sha512(withSymlink),
      })
      expect(result.status).not.toBe(0)
      expect(result.out).toContain("unsafe archive member type")
      expect(await exists(path.join(prefix, "bin/runsc"))).toBe(false)
    })

    it("refuses an archive without the helper directory", async () => {
      const prefix = await freshPrefix()
      const result = install(prefix, {
        file: missingHelpers,
        sha: await sha512(missingHelpers),
      })
      expect(result.status).not.toBe(0)
      expect(result.out).toContain("no gvisor-bin/ helper directory")
      expect(await exists(dirOf(prefix))).toBe(false)
    })

    it("does not replace an existing runsc without --force, and keeps a copy with --force", async () => {
      const prefix = await freshPrefix()
      await mkdir(path.join(prefix, "bin"), { recursive: true })
      const existing = path.join(prefix, "bin/runsc")
      await writeFile(existing, "#!/bin/sh\necho old\n", { mode: 0o755 })

      const refused = install(prefix, v1)
      expect(refused.status).not.toBe(0)
      expect(refused.out).toContain("--force")
      expect(await readFile(existing, "utf8")).toContain("echo old")
      expect(await exists(dirOf(prefix))).toBe(false)

      expectSuccess(install(prefix, v1, V1, ["--force"]))
      expect((await lstat(existing)).isSymbolicLink()).toBe(true)
      const kept = (await readdir(path.join(prefix, "bin"))).filter((n) =>
        n.startsWith("runsc.replaced."),
      )
      expect(kept).toHaveLength(1)
      expect(
        await readFile(path.join(prefix, "bin", kept[0] as string), "utf8"),
      ).toContain("echo old")
    })

    it("does not switch the active release without --force", async () => {
      const prefix = await freshPrefix()
      expectSuccess(install(prefix, v1))
      const other = install(prefix, v2, V2)
      expect(other.status).not.toBe(0)
      expect(other.out).toContain("--force")
      expect(await readlink(path.join(prefix, "bin/runsc"))).toContain(V1)
      expect(await exists(dirOf(prefix, V2))).toBe(false)
      expectSuccess(install(prefix, v2, V2, ["--force"]))
      expect(await readlink(path.join(prefix, "bin/runsc"))).toContain(V2)
      expect(runVersion(prefix)).toContain(`release-${V2}`)
      expect(await exists(dirOf(prefix, V1))).toBe(true) // the old release stays on disk
    })

    it("restores the previous links and removes the new directory if switching fails half-way", async () => {
      const prefix = await freshPrefix()
      expectSuccess(install(prefix, v1))
      const failed = install(prefix, v2, V2, ["--force"], {
        INSTALL_RUNSC_TEST_FAIL: "after-first-link",
      })
      expect(failed.status).not.toBe(0)
      expect(failed.out).toContain("previous installation is unchanged")
      expect(await readlink(path.join(prefix, "bin/runsc"))).toBe(
        path.join(dirOf(prefix), "runsc"),
      )
      expect(
        await readlink(path.join(prefix, "bin/containerd-shim-runsc-v1")),
      ).toBe(path.join(dirOf(prefix), "containerd-shim-runsc-v1"))
      expect(runVersion(prefix)).toContain(`release-${V1}`)
      expect(await exists(dirOf(prefix, V2))).toBe(false)
      expect(await stages(prefix)).toEqual([])
      const leftovers = (await readdir(path.join(prefix, "bin"))).filter((n) =>
        n.startsWith("."),
      )
      expect(leftovers).toEqual([])
      // and the previous release still verifies as installed
      expect(install(prefix, v1).out).toContain(
        "already installed and verified",
      )
    })

    it("restores a pre-existing regular runsc if the first install fails half-way", async () => {
      const prefix = await freshPrefix()
      await mkdir(path.join(prefix, "bin"), { recursive: true })
      const existing = path.join(prefix, "bin/runsc")
      await writeFile(existing, "#!/bin/sh\necho old\n", { mode: 0o755 })
      const failed = install(prefix, v1, V1, ["--force"], {
        INSTALL_RUNSC_TEST_FAIL: "after-first-link",
      })
      expect(failed.status).not.toBe(0)
      expect((await lstat(existing)).isSymbolicLink()).toBe(false)
      expect(await readFile(existing, "utf8")).toContain("echo old")
      expect(await exists(dirOf(prefix))).toBe(false)
    })

    it("rejects malformed arguments before touching the disk", async () => {
      const prefix = await freshPrefix()
      for (const args of [
        ["--release", "latest"],
        ["--release", "../20260101.0"],
        ["--prefix", "relative/path"],
        ["--sha512", "abc"],
        ["--bogus"],
      ]) {
        const result = run([
          ...args,
          "--prefix",
          args[0] === "--prefix" ? (args[1] as string) : prefix,
        ])
        expect(result.status).not.toBe(0)
      }
      expect(await readdir(prefix)).toEqual([])
    })
  },
)
