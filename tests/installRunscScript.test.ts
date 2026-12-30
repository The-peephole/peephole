import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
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
  ["bash", "tar", "bzip2", "sha512sum"].every(
    (tool) => spawnSync("which", [tool]).status === 0,
  )

function run(args: string[], env: Record<string, string> = {}) {
  const result = spawnSync("bash", [SCRIPT, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  })
  return {
    status: result.status,
    out: `${result.stdout}${result.stderr}`,
  }
}

async function sha512(file: string): Promise<string> {
  return createHash("sha512")
    .update(await readFile(file))
    .digest("hex")
}

describe.skipIf(!toolsAvailable)(
  "install-runsc.sh (local fixtures, no network)",
  () => {
    let work: string
    let good: string
    let goodSha: string
    let missingHelpers: string
    let traversal: string
    let withSymlink: string

    const tar = (name: string, dir: string, extra: string[] = []) => {
      const out = path.join(work, name)
      const result = spawnSync("tar", ["-cjf", out, ...extra, "-C", dir, "."])
      if (result.status !== 0) throw new Error(String(result.stderr))
      return out
    }
    const fakeRunsc = (version: string) =>
      `#!/bin/sh\necho "runsc version release-${version}"\necho "spec: 1.2.1"\n`

    beforeAll(async () => {
      work = await mkdtemp(path.join(os.tmpdir(), "peephole-runsc-"))

      const makeTree = async (
        name: string,
        helpers: boolean,
        version = "20260101.0",
      ) => {
        const dir = path.join(work, name)
        await mkdir(path.join(dir, "gvisor-bin"), { recursive: true })
        await writeFile(path.join(dir, "runsc"), fakeRunsc(version), {
          mode: 0o755,
        })
        await writeFile(
          path.join(dir, "containerd-shim-runsc-v1"),
          "#!/bin/sh\n",
          {
            mode: 0o755,
          },
        )
        if (helpers) {
          await writeFile(
            path.join(dir, "gvisor-bin", "gvisor_sentry"),
            "#!/bin/sh\n",
            {
              mode: 0o755,
            },
          )
          await writeFile(
            path.join(dir, "gvisor-bin", "runsc-netgofer"),
            "#!/bin/sh\n",
            {
              mode: 0o755,
            },
          )
        } else {
          await rm(path.join(dir, "gvisor-bin"), { recursive: true })
        }
        return dir
      }

      good = tar("good.tar.bz2", await makeTree("good", true))
      goodSha = await sha512(good)
      missingHelpers = tar(
        "nohelpers.tar.bz2",
        await makeTree("nohelpers", false),
      )

      const bad = await makeTree("traversal", true)
      traversal = tar("traversal.tar.bz2", bad, [
        "--transform",
        "s,^\\./runsc$,../escaped,",
      ])
      const linked = await makeTree("linked", true)
      await symlink("/etc/passwd", path.join(linked, "gvisor-bin", "evil"))
      withSymlink = tar("symlink.tar.bz2", linked)
    })

    afterAll(async () => {
      await rm(work, { recursive: true, force: true })
    })

    const freshPrefix = () => mkdtemp(path.join(work, "prefix-"))
    const install = (
      prefix: string,
      tarball: string,
      sha: string,
      extra: string[] = [],
    ) =>
      run(
        [
          "--release",
          "20260101.0",
          "--prefix",
          prefix,
          "--sha512",
          sha,
          ...extra,
        ],
        {
          GVISOR_TARBALL: tarball,
        },
      )

    it("installs the binaries and keeps the helper directory next to runsc", async () => {
      const prefix = await freshPrefix()
      const result = install(prefix, good, goodSha)
      expect(result.status).toBe(0)
      const dir = path.join(prefix, "lib/gvisor/20260101.0")
      expect((await readdir(path.join(dir, "gvisor-bin"))).sort()).toEqual([
        "gvisor_sentry",
        "runsc-netgofer",
      ])
      expect(await readlink(path.join(prefix, "bin/runsc"))).toBe(
        path.join(dir, "runsc"),
      )
      const version = spawnSync(path.join(prefix, "bin/runsc"), ["--version"], {
        encoding: "utf8",
      })
      expect(version.stdout).toContain("release-20260101.0")
      expect(
        (await readdir(path.join(prefix, "lib/gvisor"))).filter((n) =>
          n.startsWith(".stage"),
        ),
      ).toEqual([])
    })

    it("is a no-op when the same release is already installed", async () => {
      const prefix = await freshPrefix()
      expect(install(prefix, good, goodSha).status).toBe(0)
      const again = install(prefix, good, goodSha)
      expect(again.status).toBe(0)
      expect(again.out).toContain("already installed")
    })

    it("refuses a checksum mismatch and installs nothing", async () => {
      const prefix = await freshPrefix()
      const result = install(prefix, good, "0".repeat(128))
      expect(result.status).not.toBe(0)
      expect(result.out).toContain("SHA-512 mismatch")
      await expect(lstat(path.join(prefix, "bin/runsc"))).rejects.toThrow()
      await expect(
        lstat(path.join(prefix, "lib/gvisor/20260101.0")),
      ).rejects.toThrow()
    })

    it("requires a checksum for a local archive", async () => {
      const prefix = await freshPrefix()
      const result = run(["--release", "20260101.0", "--prefix", prefix], {
        GVISOR_TARBALL: good,
      })
      expect(result.status).not.toBe(0)
      expect(result.out).toContain("requires --sha512")
    })

    it("refuses an archive with a path outside the target", async () => {
      const prefix = await freshPrefix()
      const result = install(prefix, traversal, await sha512(traversal))
      expect(result.status).not.toBe(0)
      expect(result.out).toContain("unsafe archive member name")
      await expect(lstat(path.join(work, "escaped"))).rejects.toThrow()
      await expect(lstat(path.join(prefix, "bin/runsc"))).rejects.toThrow()
    })

    it("refuses an archive that contains a symbolic link", async () => {
      const prefix = await freshPrefix()
      const result = install(prefix, withSymlink, await sha512(withSymlink))
      expect(result.status).not.toBe(0)
      expect(result.out).toContain("unsafe archive member type")
      await expect(lstat(path.join(prefix, "bin/runsc"))).rejects.toThrow()
    })

    it("refuses an archive without the helper directory", async () => {
      const prefix = await freshPrefix()
      const result = install(
        prefix,
        missingHelpers,
        await sha512(missingHelpers),
      )
      expect(result.status).not.toBe(0)
      expect(result.out).toContain("no gvisor-bin/ helper directory")
      await expect(
        lstat(path.join(prefix, "lib/gvisor/20260101.0")),
      ).rejects.toThrow()
    })

    it("does not replace an existing runsc without --force, and keeps it with --force", async () => {
      const prefix = await freshPrefix()
      await mkdir(path.join(prefix, "bin"), { recursive: true })
      const existing = path.join(prefix, "bin/runsc")
      await writeFile(existing, "#!/bin/sh\necho old\n", { mode: 0o755 })

      const refused = install(prefix, good, goodSha)
      expect(refused.status).not.toBe(0)
      expect(refused.out).toContain("--force")
      expect(await readFile(existing, "utf8")).toContain("echo old")
      await expect(
        lstat(path.join(prefix, "lib/gvisor/20260101.0")),
      ).rejects.toThrow()

      expect(install(prefix, good, goodSha, ["--force"]).status).toBe(0)
      expect((await lstat(existing)).isSymbolicLink()).toBe(true)
      const kept = (await readdir(path.join(prefix, "bin"))).filter((n) =>
        n.startsWith("runsc.replaced."),
      )
      expect(kept).toHaveLength(1)
    })

    it("does not switch the active release without --force", async () => {
      const prefix = await freshPrefix()
      expect(install(prefix, good, goodSha).status).toBe(0)
      const other = run(
        ["--release", "20260202.0", "--prefix", prefix, "--sha512", goodSha],
        { GVISOR_TARBALL: good },
      )
      expect(other.status).not.toBe(0)
      expect(other.out).toContain("--force")
      expect(await readlink(path.join(prefix, "bin/runsc"))).toContain(
        "20260101.0",
      )
      const forced = run(
        [
          "--release",
          "20260202.0",
          "--prefix",
          prefix,
          "--sha512",
          goodSha,
          "--force",
        ],
        { GVISOR_TARBALL: good },
      )
      expect(forced.status).toBe(0)
      expect(await readlink(path.join(prefix, "bin/runsc"))).toContain(
        "20260202.0",
      )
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
          args[0] === "--prefix" ? args[1]! : prefix,
        ])
        expect(result.status).not.toBe(0)
      }
      expect(await readdir(prefix)).toEqual([])
    })
  },
)
