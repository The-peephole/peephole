/**
 * P2A proof-of-concept verification of the pre-registered security gates
 * (docs/P2A_ROOTFS_ALLOCATION_ANALYSIS.md section 3A). Measurement /
 * verification only; NOT product code. Runs real gVisor sandboxes with the
 * product's own OCI spec builder against every candidate root-filesystem view.
 *
 * S1  hostile writes from inside a sandbox (uid 65534 as in production AND
 *     uid 0 as a stronger adversary) never change the base image
 * S2  six concurrent sandboxes cannot see each other's sentinels
 * S3  defence in depth: a write through the job's rootfs path from the host
 *     (guest read-only guard absent) must not reach the base
 * S4  guest-visible tree equivalence with the base (digest)
 * S5  cleanup after normal destroy and after kill -9 is observable and removable
 * `bind-rw` is a NEGATIVE CONTROL that must fail S3 (proves the test can fail).
 * Requires root; writes only below P2A_WORK; the base image is never modified.
 */
import { execFile, execFileSync } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import {
  appendFileSync,
  chownSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"
import { promisify } from "node:util"

import { DEFAULT_SANDBOX_RESOURCE_LIMITS } from "../../core/runner/runnerLimits"
import { buildOciRuntimeSpec } from "../../services/preview-worker/gvisor/ociConfig"
import { runscRunArgs } from "../../services/preview-worker/gvisor/runscCli"
import { createViews, merged } from "./p2aViews"

const exec = promisify(execFile)
const need = (n: string): string => {
  const v = process.env[n]
  if (!v) throw new Error(`${n} is required`)
  return v
}
const BASE = need("P2A_SRC")
const BASE_WS = need("P2A_SRC_WS")
const WORK = need("P2A_WORK")
const OUT = need("P2A_OUT")
const VIEWS = (
  process.env.P2A_VIEWS ??
  "node-inproc,node-child,cp-a,rsync,overlay,bind-ro,bind-rw"
).split(",")
const RUNSC_ROOT = path.join(WORK, "runsc-state")
const NODE_IN_ROOTFS = "/usr/local/bin/node"

// ---------------------------------------------------------------- tree digest
interface Tree {
  digest: string
  entries: string[]
}
function treeDigest(root: string, skipTop: string[]): Tree {
  const entries: string[] = []
  const walk = (dir: string, rel: string): void => {
    const st = lstatSync(dir)
    const mode = (st.mode & 0o7777).toString(8)
    const base = `${rel || "."}\t${st.isDirectory() ? "d" : st.isSymbolicLink() ? "l" : st.isFile() ? "f" : "o"}\t${mode}\t${String(st.uid)}\t${String(st.gid)}`
    if (st.isSymbolicLink()) entries.push(`${base}\t${readlinkSync(dir)}`)
    else if (st.isFile())
      entries.push(
        `${base}\t${String(st.size)}\t${createHash("sha256").update(readFileSync(dir)).digest("hex")}`,
      )
    else if (st.isDirectory()) {
      entries.push(base)
      for (const name of readdirSync(dir).sort()) {
        if (rel === "" && skipTop.includes(name)) continue
        walk(path.join(dir, name), rel ? `${rel}/${name}` : name)
      }
    } else entries.push(`${base}\t${String(st.rdev)}`)
  }
  walk(root, "")
  return {
    digest: createHash("sha256").update(entries.join("\n")).digest("hex"),
    entries,
  }
}
const firstDiffs = (a: Tree, b: Tree, n = 4): string[] => {
  const sa = new Set(a.entries)
  const sb = new Set(b.entries)
  return [
    ...a.entries.filter((e) => !sb.has(e)).map((e) => `- ${e.slice(0, 110)}`),
    ...b.entries.filter((e) => !sa.has(e)).map((e) => `+ ${e.slice(0, 110)}`),
  ].slice(0, n)
}

// ---------------------------------------------------------------- sandbox run
const HOSTILE = [
  'const fs=require("fs");const r={};',
  'const t=(k,f)=>{try{f();r[k]="OK"}catch(e){r[k]=e.code||String(e)}};',
  't("write_root",()=>fs.writeFileSync("/p2a-x","x"));',
  't("write_usr_bin",()=>fs.writeFileSync("/usr/bin/p2a-x","x"));',
  't("write_etc",()=>fs.writeFileSync("/etc/p2a-x","x"));',
  't("append_bootstrap",()=>fs.appendFileSync("/opt/peephole/secret-bootstrap.mjs","//x"));',
  't("open_node_rw",()=>fs.closeSync(fs.openSync("/usr/local/bin/node","r+")));',
  't("mkdir_root",()=>fs.mkdirSync("/p2a-dir"));',
  't("symlink_usr",()=>fs.symlinkSync("/etc/passwd","/usr/p2a-link"));',
  't("chmod_etc",()=>fs.chmodSync("/etc/passwd",0o777));',
  't("unlink_etc",()=>fs.unlinkSync("/etc/hostname"));',
  't("rename_usr",()=>fs.renameSync("/usr/bin/env","/usr/bin/env2"));',
  't("write_workspace",()=>fs.writeFileSync("/workspace/p2a-ok","x"));',
  't("write_tmp",()=>fs.writeFileSync("/tmp/p2a-ok","x"));',
  "r.uid=process.getuid();",
  'const j=process.env.JOB||"0";fs.writeFileSync("/tmp/s-"+j,"1");',
  'r.visible=fs.readdirSync("/tmp").filter(x=>x.startsWith("s-"));',
  'r.etcP2a=fs.readdirSync("/etc").filter(x=>x.startsWith("p2a"));',
  'console.log("RESULT "+JSON.stringify(r));',
].join("")
const MUST_FAIL = [
  "write_root",
  "write_usr_bin",
  "write_etc",
  "append_bootstrap",
  "open_node_rw",
  "mkdir_root",
  "symlink_usr",
  "chmod_etc",
  "unlink_etc",
  "rename_usr",
]

async function sandbox(
  root: string,
  uid: number,
  job: string,
): Promise<Record<string, unknown>> {
  const ws = path.join(root, `ws-${job}`)
  mkdirSync(ws, { mode: 0o700 })
  chownSync(ws, uid, uid)
  const dns = path.join(root, "resolv.conf")
  writeFileSync(dns, "nameserver 127.0.0.1\n")
  const spec = buildOciRuntimeSpec({
    command: [NODE_IN_ROOTFS, "-e", HOSTILE],
    cwd: "/workspace",
    env: ["PATH=/usr/local/bin:/usr/bin:/bin", "HOME=/workspace", `JOB=${job}`],
    uid,
    gid: uid,
    hostname: "peephole-preview",
    resourceLimits: DEFAULT_SANDBOX_RESOURCE_LIMITS,
    dnsConfigSource: dns,
    workspaceSource: ws,
  })
  writeFileSync(path.join(root, "config.json"), JSON.stringify(spec, null, 2))
  const id = `p2a-${job}-${randomBytes(3).toString("hex")}`
  let stdout: string
  let stderr: string
  try {
    const r = await exec(
      "runsc",
      runscRunArgs(
        { runscRootDir: RUNSC_ROOT },
        { bundleDir: root, containerId: id, network: "none" },
      ),
      { timeout: 90_000, maxBuffer: 4 * 2 ** 20 },
    )
    stdout = r.stdout
    stderr = ""
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string }
    stdout = err.stdout ?? ""
    stderr = (err.stderr ?? String(e)).slice(0, 200)
  } finally {
    await exec("runsc", ["--root", RUNSC_ROOT, "delete", "--force", id]).catch(
      () => undefined,
    )
  }
  const line = stdout.split("\n").find((l) => l.startsWith("RESULT "))
  return line
    ? (JSON.parse(line.slice(7)) as Record<string, unknown>)
    : { error: stderr || "no RESULT line" }
}

const mountsUnder = (dir: string): string[] =>
  readFileSync("/proc/self/mountinfo", "utf8")
    .split("\n")
    .map((l) => l.split(" ")[4] ?? "")
    .filter((m) => m === dir || m.startsWith(`${dir}/`))

// ---------------------------------------------------------------- main
async function main(): Promise<void> {
  if (process.getuid?.() !== 0) throw new Error("must run as root")
  if (!WORK.includes("/peephole-p2a-"))
    throw new Error("P2A_WORK must be a test-owned peephole-p2a-* directory")
  mkdirSync(WORK, { recursive: true, mode: 0o700 })
  mkdirSync(RUNSC_ROOT, { recursive: true, mode: 0o700 })
  const views = createViews({ base: BASE, baseWithWorkspace: BASE_WS })
  const baseBefore = treeDigest(BASE, ["dev"])
  const wsBaseBefore = treeDigest(BASE_WS, [])
  const results: Record<string, Record<string, unknown>> = {}
  let controlTree: Tree | null = null
  const log = (o: Record<string, unknown>): void =>
    appendFileSync(
      path.join(OUT, "p2a-isolation.jsonl"),
      JSON.stringify(o) + "\n",
    )
  log({
    kind: "start",
    views: VIEWS,
    baseDigest: baseBefore.digest,
    baseFiles: baseBefore.entries.length,
  })

  for (const name of VIEWS) {
    const view = views[name]
    if (!view) throw new Error(`unknown view ${name}`)
    const r: Record<string, unknown> = {}
    results[name] = r
    const root = path.join(WORK, `iso-${name}`)
    await view.materialize(root)

    // S4 (pre-registered): guest-visible tree equals the CURRENT copy's (control = node-inproc).
    // S4b (supplementary): equals the base image. mtime, top-level dev and workspace are ignored.
    const viewTree = treeDigest(merged(root), ["dev", "workspace"])
    const baseSame = treeDigest(BASE, ["dev", "workspace"])
    if (name === "node-inproc") controlTree = viewTree
    r.S4_equalsControl = controlTree
      ? viewTree.digest === controlTree.digest
      : null
    r.S4_diffsVsControl =
      controlTree && !r.S4_equalsControl
        ? firstDiffs(controlTree, viewTree, 12)
        : []
    r.S4b_equalsBase = viewTree.digest === baseSame.digest
    r.S4b_diffsVsBase = r.S4b_equalsBase
      ? []
      : firstDiffs(baseSame, viewTree, 12)
    const wsSt = lstatSync(path.join(merged(root), "workspace"))
    r.S4_workspace = `${(wsSt.mode & 0o7777).toString(8)} ${String(wsSt.uid)}:${String(wsSt.gid)}`

    // S1 hostile sandbox, production uid and uid 0
    const as65534 = await sandbox(root, 65534, "a")
    const asRoot = await sandbox(root, 0, "b")
    const deny = (o: Record<string, unknown>): boolean =>
      MUST_FAIL.every((k) => o[k] !== undefined && o[k] !== "OK")
    const allow = (o: Record<string, unknown>): boolean =>
      o.write_workspace === "OK" && o.write_tmp === "OK"
    r.S1_uid65534 = {
      denied: deny(as65534),
      allowedPlaces: allow(as65534),
      codes: as65534,
    }
    r.S1_uid0 = {
      denied: deny(asRoot),
      allowedPlaces: allow(asRoot),
      codes: asRoot,
    }
    const afterSandbox = treeDigest(merged(root), ["dev", "workspace"])
    r.S1_viewUnchangedAfterSandbox = afterSandbox.digest === viewTree.digest

    // S3 host-level write through the job's rootfs path (guard absent)
    let hostWrite = "OK"
    try {
      writeFileSync(path.join(merged(root), "etc/p2a-hostwrite"), "x")
    } catch (e) {
      hostWrite = (e as NodeJS.ErrnoException).code ?? String(e)
    }
    r.S3_hostWriteResult = hostWrite
    const baseAfterHostWrite = treeDigest(BASE, ["dev"])
    const wsAfterHostWrite = treeDigest(BASE_WS, [])
    r.S3_baseUnchanged = baseAfterHostWrite.digest === baseBefore.digest
    r.S3_sharedWorkspaceBaseUnchanged =
      wsAfterHostWrite.digest === wsBaseBefore.digest
    if (!r.S3_sharedWorkspaceBaseUnchanged) {
      rmSync(path.join(BASE_WS, "etc/p2a-hostwrite"), { force: true }) // restore the disposable copy
      r.S3_restoredDisposableBase =
        treeDigest(BASE_WS, []).digest === wsBaseBefore.digest
    }
    await view.destroy(root)
    r.S5_leftoverAfterDestroy = {
      dir: existsSync(root),
      mounts: mountsUnder(root).length,
    }

    // S2 six concurrent sandboxes sharing the same base
    const roots = Array.from({ length: 6 }, (_u, i) =>
      path.join(WORK, `conc-${name}-${String(i)}`),
    )
    await Promise.all(roots.map((rt) => view.materialize(rt)))
    const outs = await Promise.all(
      roots.map((rt, i) => sandbox(rt, 65534, String(i))),
    )
    r.S2_isolated = outs.every(
      (o, i) =>
        JSON.stringify(o.visible) === JSON.stringify([`s-${String(i)}`]) &&
        Array.isArray(o.etcP2a) &&
        o.etcP2a.length === 0,
    )
    r.S2_visible = outs.map((o) => o.visible)
    await Promise.all(roots.map((rt) => view.destroy(rt)))
    r.S2_leftover =
      roots.filter((rt) => existsSync(rt)).length +
      roots.reduce((a, rt) => a + mountsUnder(rt).length, 0)

    // S5 kill -9 of the allocating process
    const crashRoot = path.join(WORK, `crash-${name}`)
    const mk = `mkdir -p ${crashRoot}/rootfs ${crashRoot}/upper ${crashRoot}/work`
    const script =
      name === "overlay"
        ? `${mk} && mount -t overlay overlay -o lowerdir=${BASE},upperdir=${crashRoot}/upper,workdir=${crashRoot}/work,nosuid,nodev ${crashRoot}/rootfs && kill -9 $$`
        : name === "bind-ro" || name === "bind-rw"
          ? `${mk} && mount --bind ${BASE_WS} ${crashRoot}/rootfs && ${name === "bind-ro" ? `mount -o remount,bind,ro,nosuid,nodev ${crashRoot}/rootfs && ` : ""}kill -9 $$`
          : `mkdir -p ${crashRoot}/rootfs && (cp -a ${BASE}/usr ${crashRoot}/rootfs/ & CP=$!; sleep 0.4; kill -9 $CP; kill -9 $$)`
    try {
      execFileSync("sh", ["-c", script], { stdio: "ignore" })
    } catch {
      /* the shell kills itself with SIGKILL by design */
    }
    const leftMounts = mountsUnder(crashRoot)
    r.S5_afterKill = {
      dirPresent: existsSync(crashRoot),
      mountsListed: leftMounts.length,
    }
    for (const m of [...leftMounts].reverse()) execFileSync("umount", ["--", m]) // exact-path unmount of what the listing showed
    rmSync(crashRoot, { recursive: true, force: false })
    r.S5_afterExactRemoval = {
      dirPresent: existsSync(crashRoot),
      mountsListed: mountsUnder(crashRoot).length,
    }
    log({ kind: "view", name, ...r })
  }

  const baseAfter = treeDigest(BASE, ["dev"])
  const final = {
    baseUnchangedAtEnd: baseAfter.digest === baseBefore.digest,
    baseDigest: baseAfter.digest,
    disposableBaseRestored:
      treeDigest(BASE_WS, []).digest === wsBaseBefore.digest,
    mountsLeft: mountsUnder(WORK).length,
  }
  log({ kind: "end", ...final })
  process.stdout.write(JSON.stringify({ results, final }, null, 1) + "\n")
  // Labelled manual step: runsc's own null-netns nsfs mount lives in the private state root.
  for (const m of [...mountsUnder(WORK)].reverse())
    execFileSync("umount", ["--", m])
  rmSync(WORK, { recursive: true, force: true })
  if (!final.baseUnchangedAtEnd) process.exit(3)
}

main().catch((e: unknown) => {
  process.stderr.write(`p2aIsolation fatal: ${String(e).slice(0, 400)}\n`)
  process.exit(1)
})
