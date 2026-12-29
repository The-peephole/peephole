/**
 * P2A proof-of-concept micro-benchmark (measurement only; NOT product code and
 * not wired into the product). Compares ways of giving one job a root
 * filesystem view and ways of sizing the base image, under N concurrent
 * allocations, with the same host sampling as p1bCopyBench.
 *
 * Modes (P2A_PLAN entries are `mode:N`):
 *   node-inproc   fs.cp in this process (control = what allocate() does today)
 *   node-child    fs.cp, one child Node process per copy
 *   cp-a          coreutils `cp -a` of the top-level entries except `dev`
 *   rsync         `rsync -a --exclude=/dev`
 *   overlay       overlayfs: lower = base (ro), per-job upper/work, merged
 *   bind-ro       read-only bind mount of a base that already contains /workspace
 *   size-walk     directoryLogicalBytes() from the product (control)
 *   size-du       `du -sb --apparent-size`
 *   size-cache    cached size keyed by the image identity (stat of the root)
 * Every materialisation also creates /workspace (0755) like allocate() does.
 * Requires root; writes only below P2A_DST (a test-owned directory).
 */
import { execFile } from "node:child_process"
import { appendFileSync, existsSync, readFileSync, readdirSync } from "node:fs"
import { mkdir, rm, stat } from "node:fs/promises"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { promisify } from "node:util"

import { directoryLogicalBytes } from "../../services/preview-worker/gvisor/sandboxDisk"
import { createViews, merged } from "./p2aViews"

const run = promisify(execFile)
const need = (n: string): string => {
  const v = process.env[n]
  if (!v) throw new Error(`${n} is required`)
  return v
}
const SRC = need("P2A_SRC")
const SRC_WS = process.env.P2A_SRC_WS ?? "" // base that already contains /workspace (bind-ro only)
const DST = need("P2A_DST")
const OUT = need("P2A_OUT")
const DISK = process.env.P2A_DISK ?? "sdd"
const REPS = Number(process.env.P2A_REPS ?? 2)
const RUN_LABEL = process.env.P2A_RUN ?? "run"
const PLAN = need("P2A_PLAN")
  .split(",")
  .map((s) => {
    const [mode, n] = s.split(":")
    return { mode: mode ?? "", n: Number(n ?? 1) }
  })

const views = createViews({ base: SRC, baseWithWorkspace: SRC_WS })
interface Cell {
  materialize: (i: number, root: string) => Promise<void>
  destroy: (i: number, root: string) => Promise<void>
}
let sizeCache: { key: string; bytes: number } | null = null
const imageKey = async (): Promise<string> => {
  const st = await stat(SRC)
  return `${SRC}|${String(st.dev)}|${String(st.ino)}|${String(st.mtimeMs)}|${String(st.ctimeMs)}`
}
const cells: Record<string, Cell> = {
  ...Object.fromEntries(
    Object.entries(views).map(([name, v]) => [
      name,
      {
        materialize: (_i: number, root: string) => v.materialize(root),
        destroy: (_i: number, root: string) => v.destroy(root),
      },
    ]),
  ),
  "size-walk": {
    materialize: async () => void (await directoryLogicalBytes(SRC)),
    destroy: async () => undefined,
  },
  "size-du": {
    materialize: async () =>
      void (await run("du", ["-sb", "--apparent-size", SRC])),
    destroy: async () => undefined,
  },
  "size-cache": {
    materialize: async () => {
      const key = await imageKey()
      if (sizeCache?.key === key) return
      sizeCache = { key, bytes: await directoryLogicalBytes(SRC) }
    },
    destroy: async () => undefined,
  },
}

const stat1 = (): {
  busy: number
  total: number
  iow: number
  ioMs: number
  sectW: number
} => {
  const f = (readFileSync("/proc/stat", "utf8").split("\n")[0] ?? "")
    .split(/\s+/)
    .slice(1)
    .map(Number)
  const total = f.reduce((a, b) => a + b, 0)
  const idle = (f[3] ?? 0) + (f[4] ?? 0)
  const d = readFileSync("/proc/diskstats", "utf8")
    .split("\n")
    .map((l) => l.trim().split(/\s+/))
    .find((x) => x[2] === DISK)
  return {
    busy: total - idle,
    total,
    iow: f[4] ?? 0,
    ioMs: Number(d?.[12] ?? 0),
    sectW: Number(d?.[9] ?? 0),
  }
}
const selfTicks = (): { main: number; all: number } => {
  let all = 0
  let main = 0
  for (const tid of readdirSync("/proc/self/task"))
    try {
      const raw = readFileSync(`/proc/self/task/${tid}/stat`, "utf8")
      const f = raw.slice(raw.lastIndexOf(")") + 2).split(" ")
      const v = Number(f[11] ?? 0) + Number(f[12] ?? 0)
      all += v
      if (tid === String(process.pid)) main = v
    } catch {
      /* thread exited */
    }
  return { main, all }
}
const mountsUnder = (): number =>
  readFileSync("/proc/self/mountinfo", "utf8")
    .split("\n")
    .filter((l) => l.includes(` ${DST}/`)).length

async function main(): Promise<void> {
  if (process.getuid?.() !== 0) throw new Error("must run as root")
  if (
    !path.basename(DST).startsWith("peephole-p2a-") &&
    !DST.includes("/peephole-p2a-")
  )
    throw new Error("P2A_DST must be a test-owned peephole-p2a-* directory")
  await mkdir(DST, { recursive: true, mode: 0o700 })
  for (const spec of PLAN) {
    const cell = cells[spec.mode]
    if (!cell) throw new Error(`unknown mode ${spec.mode}`)
    for (let rep = 1; rep <= REPS; rep++) {
      const avail =
        Number(
          /MemAvailable:\s+(\d+)/.exec(
            readFileSync("/proc/meminfo", "utf8"),
          )?.[1] ?? 0,
        ) / 1024
      if (avail < 3000)
        throw new Error(
          `MemAvailable ${avail.toFixed(0)} MB below the 3000 MB guard`,
        )
      const roots = Array.from({ length: spec.n }, (_u, i) =>
        path.join(
          DST,
          `${spec.mode}-${String(spec.n)}-${String(rep)}-${String(i)}`,
        ),
      )
      const s0 = stat1()
      const k0 = selfTicks()
      const t0 = performance.now()
      const mat = await Promise.all(
        roots.map(async (r, i) => {
          const t = performance.now()
          await cell.materialize(i, r)
          return performance.now() - t
        }),
      )
      const wallMat = performance.now() - t0
      const s1 = stat1()
      const k1 = selfTicks()
      // light consistency check of what the job would see
      const probe =
        roots[0] && !spec.mode.startsWith("size-")
          ? existsSync(path.join(merged(roots[0]), "workspace")) &&
            existsSync(path.join(merged(roots[0]), "usr/local/bin/node"))
          : null
      const t1 = performance.now()
      const des = await Promise.all(
        roots.map(async (r, i) => {
          const t = performance.now()
          await cell.destroy(i, r)
          return performance.now() - t
        }),
      )
      const wallDes = performance.now() - t1
      const s2 = stat1()
      const secs = wallMat / 1000
      appendFileSync(
        path.join(OUT, "p2a-bench.jsonl"),
        JSON.stringify({
          run: RUN_LABEL,
          mode: spec.mode,
          n: spec.n,
          rep,
          materializeMs: mat,
          destroyMs: des,
          wallMaterializeMs: wallMat,
          wallDestroyMs: wallDes,
          viewOk: probe,
          hostCpuAvg:
            (100 * (s1.busy - s0.busy)) / Math.max(1, s1.total - s0.total),
          iowaitAvg:
            (100 * (s1.iow - s0.iow)) / Math.max(1, s1.total - s0.total),
          diskWrittenMBMaterialize: ((s1.sectW - s0.sectW) * 512) / 2 ** 20,
          diskWrittenMBDestroy: ((s2.sectW - s1.sectW) * 512) / 2 ** 20,
          diskUtilAvg: Math.min(
            100,
            (100 * (s1.ioMs - s0.ioMs)) / Math.max(1, wallMat),
          ),
          nodeMainCores: (k1.main - k0.main) / 100 / secs,
          nodeAllCores: (k1.all - k0.all) / 100 / secs,
          mountsLeftAfterDestroy: mountsUnder(),
          dirsLeft: existsSync(DST) ? readdirSync(DST).length : -1,
        }) + "\n",
      )
      await sleep(3000)
    }
  }
  await rm(DST, { recursive: true, force: true })
}

main().catch((e: unknown) => {
  process.stderr.write(`p2aRootfsBench fatal: ${String(e).slice(0, 300)}\n`)
  process.exit(1)
})
