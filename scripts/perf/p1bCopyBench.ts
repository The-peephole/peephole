/**
 * P1B micro-benchmark: reproduces, in isolation, the per-job base-rootfs copy
 * that GVisorSandboxProvisioner.allocate() performs (fs.cp, recursive,
 * verbatimSymlinks, /dev skipped) and varies only the execution model:
 *   inproc    N concurrent fs.cp in ONE Node process (what N worker loops do)
 *   multi     N concurrent fs.cp, each in its OWN Node process
 *   coreutils N concurrent `cp -a`
 * UV_THREADPOOL_SIZE is controlled by the caller's environment.
 * Measurement only. Writes under P1B_DST (a test-owned directory).
 */
import { execFile, execFileSync } from "node:child_process"
import { appendFileSync, readFileSync, readdirSync } from "node:fs"
import { cp, mkdir, rm } from "node:fs/promises"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { promisify } from "node:util"

const run = promisify(execFile)
const need = (n: string): string => {
  const v = process.env[n]
  if (!v) throw new Error(`${n} is required`)
  return v
}
const SRC = need("P1B_SRC")
const DST = need("P1B_DST")
const OUT = need("P1B_OUT")
const MODE = need("P1B_MODE")
const N = Number(need("P1B_N"))
const REPS = Number(process.env.P1B_REPS ?? 2)
const DISK = process.env.P1B_DISK ?? "sdd"

const filter = (source: string): boolean => {
  const rel = path.relative(SRC, source)
  return !(rel === "dev" || rel.startsWith("dev" + path.sep))
}
const copyOne = async (dest: string): Promise<number> => {
  const t0 = performance.now()
  await cp(SRC, dest, { recursive: true, filter, verbatimSymlinks: true })
  return performance.now() - t0
}
const childCode = `
const {cp}=require("node:fs/promises");const path=require("node:path");
const SRC=process.argv[1],DEST=process.argv[2];
const filter=(s)=>{const r=path.relative(SRC,s);return !(r==="dev"||r.startsWith("dev"+path.sep))};
const t=performance.now();cp(SRC,DEST,{recursive:true,filter,verbatimSymlinks:true}).then(()=>console.log(String(performance.now()-t)));`

const stat = (): {
  busy: number
  total: number
  ioMs: number
  sectW: number
} => {
  const f = (readFileSync("/proc/stat", "utf8").split("\n")[0] ?? "")
    .split(/\s+/)
    .slice(1)
    .map(Number)
  const idle = (f[3] ?? 0) + (f[4] ?? 0)
  const total = f.reduce((a, b) => a + b, 0)
  const d = readFileSync("/proc/diskstats", "utf8")
    .split("\n")
    .map((l) => l.trim().split(/\s+/))
    .find((x) => x[2] === DISK)
  return {
    busy: total - idle,
    total,
    ioMs: Number(d?.[12] ?? 0),
    sectW: Number(d?.[9] ?? 0),
  }
}
const selfTicks = (): {
  main: number
  all: number
  busyThreads: Map<string, number>
} => {
  const m = new Map<string, number>()
  let all = 0
  let main = 0
  for (const tid of readdirSync("/proc/self/task"))
    try {
      const raw = readFileSync(`/proc/self/task/${tid}/stat`, "utf8")
      const f = raw.slice(raw.lastIndexOf(")") + 2).split(" ")
      const v = Number(f[11] ?? 0) + Number(f[12] ?? 0)
      m.set(tid, v)
      all += v
      if (tid === String(process.pid)) main = v
    } catch {
      /* gone */
    }
  return { main, all, busyThreads: m }
}

async function main(): Promise<void> {
  await mkdir(DST, { recursive: true, mode: 0o700 })
  for (let rep = 1; rep <= REPS; rep++) {
    const dests = Array.from({ length: N }, (_u, i) =>
      path.join(DST, `copy-${String(rep)}-${String(i)}`),
    )
    const s0 = stat()
    const k0 = selfTicks()
    let peakBusyThreads = 0
    let peakUtil = 0
    let prev = s0
    const iv = setInterval(() => {
      const cur = stat()
      peakUtil = Math.max(
        peakUtil,
        Math.min(100, (100 * (cur.ioMs - prev.ioMs)) / 250),
      )
      const k = selfTicks()
      let busy = 0
      for (const [tid, v] of k.busyThreads)
        if (v - (k0.busyThreads.get(tid) ?? v) > 0) busy += 1
      peakBusyThreads = Math.max(peakBusyThreads, busy)
      prev = cur
    }, 250)
    const t0 = performance.now()
    let durations: number[]
    if (MODE === "inproc") durations = await Promise.all(dests.map(copyOne))
    else if (MODE === "multi")
      durations = await Promise.all(
        dests.map(async (d) =>
          Number(
            (
              await run(process.execPath, ["-e", childCode, SRC, d])
            ).stdout.trim(),
          ),
        ),
      )
    else
      durations = await Promise.all(
        dests.map(async (d) => {
          const t = performance.now()
          await run("cp", ["-a", "--no-preserve=xattr", SRC, d]).catch(() =>
            run("cp", ["-a", SRC, d]),
          )
          return performance.now() - t
        }),
      )
    const wall = performance.now() - t0
    clearInterval(iv)
    const s1 = stat()
    const k1 = selfTicks()
    const secs = wall / 1000
    appendFileSync(
      path.join(OUT, "copybench.jsonl"),
      JSON.stringify({
        mode: MODE,
        n: N,
        rep,
        uvThreadpool: process.env.UV_THREADPOOL_SIZE ?? "default(4)",
        wallMs: wall,
        perCopyMs: durations,
        hostCpuAvg:
          (100 * (s1.busy - s0.busy)) / Math.max(1, s1.total - s0.total),
        diskWrittenMB: ((s1.sectW - s0.sectW) * 512) / 2 ** 20,
        diskUtilAvg: Math.min(100, (100 * (s1.ioMs - s0.ioMs)) / wall),
        diskUtilPeak: peakUtil,
        nodeMainCores: (k1.main - k0.main) / 100 / secs,
        nodeAllCores: (k1.all - k0.all) / 100 / secs,
        nodeThreadsTouched: peakBusyThreads,
      }) + "\n",
    )
    execFileSync("rm", ["-rf", "--one-file-system", "--", ...dests])
    await rm(DST, { recursive: false, force: true }).catch(() => undefined)
    await mkdir(DST, { recursive: true, mode: 0o700 })
    await sleep(3000)
  }
  await rm(DST, { recursive: true, force: true })
}

main().catch((e: unknown) => {
  process.stderr.write(`copybench fatal: ${String(e).slice(0, 300)}\n`)
  process.exit(1)
})
