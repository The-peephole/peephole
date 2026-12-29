/**
 * P2A proof-of-concept: ways to give one job a root filesystem view.
 * Measurement / verification helper only; NOT product code and not imported by
 * any product module. Every view lives at `<root>/rootfs` (the OCI bundle
 * layout) and always provides `/workspace` (0755), like allocate() does.
 */
import { execFile } from "node:child_process"
import { readdirSync } from "node:fs"
import { chmod, cp, mkdir, rm } from "node:fs/promises"
import path from "node:path"
import { promisify } from "node:util"

const run = promisify(execFile)

export interface ViewConfig {
  /** Trusted base image (read-only; never modified by any view). */
  base: string
  /** Disposable copy of the base that already contains /workspace (bind-ro, bind-rw). */
  baseWithWorkspace: string
}
export interface View {
  materialize(root: string): Promise<void>
  destroy(root: string): Promise<void>
}

export const merged = (root: string): string => path.join(root, "rootfs")
const upper = (root: string): string => path.join(root, "upper")
const work = (root: string): string => path.join(root, "work")

const isDev = (base: string, source: string): boolean => {
  const rel = path.relative(base, source)
  return rel === "dev" || rel.startsWith("dev" + path.sep)
}
const mkWorkspace = async (rootfs: string): Promise<void> => {
  await mkdir(path.join(rootfs, "workspace"), { recursive: true, mode: 0o755 })
}
const rmTree = (root: string): Promise<void> =>
  rm(root, { recursive: true, force: false })

const CHILD_COPY = `
const {cp}=require("node:fs/promises");const path=require("node:path");
const SRC=process.argv[1],DEST=process.argv[2];
const filter=(s)=>{const r=path.relative(SRC,s);return !(r==="dev"||r.startsWith("dev"+path.sep))};
cp(SRC,DEST,{recursive:true,filter,verbatimSymlinks:true}).then(()=>process.exit(0));`

export function createViews(config: ViewConfig): Record<string, View> {
  const { base, baseWithWorkspace } = config
  const bindMount = async (root: string, readOnly: boolean): Promise<void> => {
    await mkdir(merged(root), { recursive: true, mode: 0o755 })
    await run("mount", ["--bind", baseWithWorkspace, merged(root)])
    if (readOnly)
      await run("mount", ["-o", "remount,bind,ro,nosuid,nodev", merged(root)])
  }
  const unmount = async (root: string): Promise<void> => {
    await run("umount", ["--", merged(root)])
    await rmTree(root)
  }
  return {
    // Control: exactly what GVisorSandboxProvisioner.allocate() does today.
    "node-inproc": {
      materialize: async (root) => {
        await cp(base, merged(root), {
          recursive: true,
          filter: (s) => !isDev(base, s),
          verbatimSymlinks: true,
        })
        await mkWorkspace(merged(root))
      },
      destroy: rmTree,
    },
    "node-child": {
      materialize: async (root) => {
        await mkdir(root, { recursive: true, mode: 0o700 })
        await run(process.execPath, ["-e", CHILD_COPY, base, merged(root)])
        await mkWorkspace(merged(root))
      },
      destroy: rmTree,
    },
    "cp-a": {
      materialize: async (root) => {
        await mkdir(merged(root), { recursive: true, mode: 0o700 })
        await run("chmod", ["--reference", base, merged(root)])
        const entries = readdirSync(base).filter((e) => e !== "dev")
        await run("cp", [
          "-a",
          "--",
          ...entries.map((e) => path.join(base, e)),
          merged(root),
        ])
        await mkWorkspace(merged(root))
      },
      destroy: rmTree,
    },
    rsync: {
      materialize: async (root) => {
        await mkdir(merged(root), { recursive: true, mode: 0o700 })
        await run("rsync", [
          "-a",
          "--exclude=/dev",
          `${base}/`,
          `${merged(root)}/`,
        ])
        await mkWorkspace(merged(root))
      },
      destroy: rmTree,
    },
    // Shared read-only lower; writes (including the /workspace mount point)
    // go to a tiny per-job upper layer.
    overlay: {
      materialize: async (root) => {
        await mkdir(merged(root), { recursive: true, mode: 0o755 })
        await mkdir(upper(root), { mode: 0o755 })
        await mkdir(work(root), { mode: 0o700 })
        await run("mount", [
          "-t",
          "overlay",
          "overlay",
          "-o",
          `lowerdir=${base},upperdir=${upper(root)},workdir=${work(root)},nosuid,nodev`,
          merged(root),
        ])
        await mkWorkspace(merged(root))
        await chmod(path.join(merged(root), "workspace"), 0o755)
      },
      destroy: async (root) => {
        await run("umount", ["--", merged(root)])
        await rmTree(root)
      },
    },
    // Shared base with a kernel-enforced read-only bind mount (needs /workspace baked in).
    "bind-ro": {
      materialize: (root) => bindMount(root, true),
      destroy: unmount,
    },
    // NEGATIVE CONTROL for the defence-in-depth gate: a read-write bind of the
    // shared base. Not a candidate; only proves that the test can fail.
    "bind-rw": {
      materialize: (root) => bindMount(root, false),
      destroy: unmount,
    },
  }
}
