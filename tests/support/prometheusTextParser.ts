/**
 * A strict parser for the subset of the Prometheus text format that the
 * formatter may produce. It exists so the tests judge the *text*, not the
 * formatter's own idea of it. Anything outside the grammar throws.
 */

export interface ParsedSample {
  name: string
  labels: Record<string, string>
  value: number
}

export interface ParsedFamily {
  name: string
  help: string
  type: "counter" | "gauge" | "histogram"
  samples: ParsedSample[]
}

const NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/
const NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$/
const LABEL_PAIR = /([a-z_][a-z0-9_]*)="((?:[^"\\]|\\["\\n])*)"/y

function parseLabels(text: string): Record<string, string> {
  const labels: Record<string, string> = {}
  if (text === "") return labels
  LABEL_PAIR.lastIndex = 0
  let position = 0
  for (;;) {
    LABEL_PAIR.lastIndex = position
    const match = LABEL_PAIR.exec(text)
    if (!match) throw new Error(`bad label syntax at ${String(position)}`)
    const key = match[1] as string
    if (key in labels) throw new Error(`duplicate label ${key}`)
    labels[key] = match[2] as string
    position = LABEL_PAIR.lastIndex
    if (position === text.length) return labels
    if (text[position] !== ",") throw new Error("expected a comma")
    position += 1
    if (position === text.length) throw new Error("trailing comma")
  }
}

export function parseExposition(text: string): ParsedFamily[] {
  if (text === "") return []
  if (!text.endsWith("\n")) throw new Error("missing final newline")
  if (/[^\x20-\x7e\n]/.test(text))
    throw new Error("non-ASCII or control character")
  const lines = text.slice(0, -1).split("\n")
  const families: ParsedFamily[] = []
  const names = new Set<string>()
  let current: ParsedFamily | undefined
  let expectType: ParsedFamily | undefined

  for (const line of lines) {
    if (line === "") throw new Error("empty line")
    const help = /^# HELP ([a-zA-Z_:][a-zA-Z0-9_:]*) (.+)$/.exec(line)
    if (help) {
      if (expectType) throw new Error("HELP before TYPE of the previous family")
      const name = help[1] as string
      if (names.has(name)) throw new Error(`duplicate family ${name}`)
      names.add(name)
      current = { name, help: help[2] as string, type: "gauge", samples: [] }
      expectType = current
      continue
    }
    const type =
      /^# TYPE ([a-zA-Z_:][a-zA-Z0-9_:]*) (counter|gauge|histogram)$/.exec(line)
    if (type) {
      if (!expectType || expectType.name !== type[1])
        throw new Error("TYPE without its HELP")
      expectType.type = type[2] as ParsedFamily["type"]
      families.push(expectType)
      expectType = undefined
      continue
    }
    if (line.startsWith("#")) throw new Error(`unexpected comment: ${line}`)
    if (!current || expectType) throw new Error("sample before HELP/TYPE")
    const sample = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{(.*)\})? (\S+)$/.exec(line)
    if (!sample) throw new Error(`bad sample line: ${line}`)
    const name = sample[1] as string
    const allowed =
      current.type === "histogram"
        ? [
            `${current.name}_bucket`,
            `${current.name}_sum`,
            `${current.name}_count`,
          ]
        : [current.name]
    if (!allowed.includes(name) || !NAME.test(name))
      throw new Error(`sample ${name} does not belong to ${current.name}`)
    const raw = sample[3] as string
    if (!NUMBER.test(raw)) throw new Error(`bad number ${raw}`)
    const value = Number(raw)
    if (!Number.isFinite(value)) throw new Error("non-finite value")
    current.samples.push({ name, labels: parseLabels(sample[2] ?? ""), value })
  }
  if (expectType) throw new Error("HELP without TYPE")

  const seen = new Set<string>()
  for (const family of families) {
    for (const sample of family.samples) {
      const identity = `${sample.name}|${JSON.stringify(
        Object.entries(sample.labels).sort(([a], [b]) => (a < b ? -1 : 1)),
      )}`
      if (seen.has(identity)) throw new Error(`duplicate series ${identity}`)
      seen.add(identity)
      if (family.type === "counter" && sample.value < 0)
        throw new Error("negative counter")
    }
    if (family.type === "histogram") checkHistogram(family)
  }
  return families
}

function checkHistogram(family: ParsedFamily): void {
  const groups = new Map<
    string,
    {
      buckets: Array<{ le: string; value: number }>
      sum: number[]
      count: number[]
    }
  >()
  for (const sample of family.samples) {
    const { le, ...rest } = sample.labels
    const key = JSON.stringify(Object.entries(rest).sort())
    let group = groups.get(key)
    if (!group) groups.set(key, (group = { buckets: [], sum: [], count: [] }))
    if (sample.name.endsWith("_bucket")) {
      if (le === undefined) throw new Error("bucket without le")
      group.buckets.push({ le, value: sample.value })
    } else {
      if (le !== undefined) throw new Error("le on sum/count")
      ;(sample.name.endsWith("_sum") ? group.sum : group.count).push(
        sample.value,
      )
    }
  }
  for (const group of groups.values()) {
    if (group.sum.length !== 1 || group.count.length !== 1)
      throw new Error("a histogram needs exactly one _sum and one _count")
    const last = group.buckets[group.buckets.length - 1]
    if (!last || last.le !== "+Inf")
      throw new Error("the last bucket must be +Inf")
    let previousBound = Number.NEGATIVE_INFINITY
    let previousValue = 0
    for (const bucket of group.buckets.slice(0, -1)) {
      const bound = Number(bucket.le)
      if (!Number.isFinite(bound) || bound <= previousBound)
        throw new Error("bounds must be finite and increasing")
      if (bucket.value < previousValue)
        throw new Error("buckets must be cumulative")
      previousBound = bound
      previousValue = bucket.value
    }
    if (last.value < previousValue) throw new Error("+Inf below the last bound")
    if (last.value !== group.count[0]) throw new Error("+Inf must equal _count")
    if ((group.sum[0] as number) < 0) throw new Error("negative _sum")
  }
}
