import { gunzipSync } from 'node:zlib'
import type { Deps, Details, Provider } from './deps.ts'
import { FAST_MS } from './collector.ts'
import { createLinux } from './linux.ts'
import { createMac } from './mac.ts'
import type { CpuTimes, Proc } from './parse.ts'
import { createSampler } from './sampler.ts'

type Space = { blocks: number; bsize: number; bavail: number; bfree: number }
type Block = {
  kind: string
  at: number
  os?: string
  cpus?: CpuTimes[]
  total?: number
  space?: Space
  out: Record<string, string>
  files: Record<string, string>
  dirs: Record<string, string[]>
}
export type FeedInput = NonNullable<Parameters<ReturnType<typeof createSampler>['read']>[0]>

const MAX_BLOCK = 32 * 1024 * 1024
const MAX_PARTS = 5000
const KEEP_OPEN = 8
const MAX_DRIFT_MS = 15_000
const KINDS = new Set(['rare', 'fast', 'procs', 'slow', 'sockets'])

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0

function texts(v: unknown): Record<string, string> {
  return isObject(v) ? Object.fromEntries(Object.entries(v).filter((e): e is [string, string] => typeof e[1] === 'string')) : {}
}

function lists(v: unknown): Record<string, string[]> {
  return isObject(v) ? Object.fromEntries(Object.entries(v).map(([k, list]) => [k, Array.isArray(list) ? list.map(String) : []])) : {}
}

function toBlock(raw: unknown): Block | null {
  if (!isObject(raw) || !KINDS.has(String(raw.kind)) || !isCount(raw.at)) return null
  const block: Block = { kind: String(raw.kind), at: raw.at, out: texts(raw.out), files: texts(raw.files), dirs: lists(raw.dirs) }
  if (block.kind !== 'fast') return block
  const { cpus, total, space } = raw
  if (!Array.isArray(cpus) || !cpus.length || cpus.length > 1024 || !isCount(total) || !total || !isObject(space)) return null
  if (!cpus.every((c) => isObject(c) && ['user', 'nice', 'sys', 'idle', 'irq'].every((k) => isCount(c[k])))) return null
  if (!['blocks', 'bsize', 'bavail', 'bfree'].every((k) => isCount(space[k]))) return null
  return { ...block, os: String(raw.os), cpus: cpus as CpuTimes[], total, space: space as Space }
}

export function createFeed(clock: () => number = Date.now) {
  const open = new Map<number, string[]>()
  const out = new Map<string, string>()
  let files = new Map<string, Record<string, string>>()
  let dirs = new Map<string, Record<string, string[]>>()
  const latest = new Map<string, Block>()
  let offset: number | null = null
  let sampler: ReturnType<typeof createSampler> | null = null
  let provider: Provider | null = null
  let last = 0
  let primed = false
  let ready = false
  let missing = false
  let chain: Promise<void> = Promise.resolve()

  const timeOf = (kind: string) => (latest.get(kind)?.at ?? 0) + (offset ?? 0)
  const find = <T>(from: Map<string, Record<string, T>>, path: string): T | undefined => {
    for (const group of from.values()) if (Object.hasOwn(group, path)) return group[path]
    return undefined
  }
  const deps: Deps = {
    run: async (command, args) => out.get([command, ...args].join(' ')) || null,
    read: async (path) => find(files, path) ?? '',
    list: async (path) => find(dirs, path) ?? [],
    readlink: async () => null
  }

  function once<T>(kind: string, load: () => Promise<T | null>): () => Promise<T | null> {
    let seen: Block | undefined
    let value: Promise<T | null> = Promise.resolve(null)
    return () => {
      const block = latest.get(kind)
      if (block && block !== seen) {
        seen = block
        value = load()
      }
      return value
    }
  }

  function build(os: string): Provider {
    const total = () => latest.get('fast')?.total ?? 0
    const base = os === 'darwin'
      ? createMac(deps, { total, now: () => timeOf('slow') })
      : createLinux(deps, '', '', { total, now: () => timeOf('procs') })
    return {
      ...base,
      note: async () => null,
      procs: once<Proc[]>('procs', () => base.procs()),
      details: once<Details>('slow', () => base.details(true, true)),
      identify: async () => null,
      cwds: async () => new Map(),
      args: async () => new Map(),
      quit: async () => ({ ok: false, reason: 'Not allowed on another machine' })
    }
  }

  function whole(block: Block): boolean {
    return block.os === 'darwin' ? !!block.out.vm_stat : !!block.files['/proc/meminfo']
  }

  async function apply(block: Block): Promise<void> {
    if (offset === null || Math.abs(clock() - block.at - offset) > MAX_DRIFT_MS) offset = clock() - block.at
    if (block.kind === 'fast' && !whole(block)) return
    for (const [key, text] of Object.entries(block.out)) out.set(key, text)
    files.set(block.kind, block.files)
    dirs.set(block.kind, block.dirs)
    latest.set(block.kind, block)
    if (block.kind !== 'fast' || !latest.has('rare')) return
    if (!provider || !sampler) {
      provider = build(String(block.os))
      sampler = createSampler({
        provider, clock, manual: true, selfPids: [],
        now: () => timeOf('fast'),
        cpus: () => latest.get('fast')?.cpus ?? [],
        space: async () => latest.get('fast')?.space ?? null
      })
    }
    if (!primed) {
      primed = true
      sampler.prime()
      return
    }
    await sampler.push()
    ready = true
  }

  function take(id: number, index: number, count: number, text: string): boolean {
    if (id <= last || count < 1 || count > MAX_PARTS || index >= count) return false
    const parts = open.get(id) ?? []
    parts[index] = text
    open.set(id, parts)
    if (parts.filter((p) => p !== undefined).length < count) {
      for (const key of [...open.keys()].slice(0, -KEEP_OPEN)) open.delete(key)
      return false
    }
    open.delete(id)
    let block: Block | null = null
    try {
      block = toBlock(JSON.parse(gunzipSync(Buffer.from(parts.join(''), 'base64'), { maxOutputLength: MAX_BLOCK }).toString('utf8')))
    } catch {
      block = null
    }
    if (!block) return false
    last = id
    const good = block
    chain = chain.then(() => apply(good)).catch(() => undefined)
    return good.kind === 'fast'
  }

  async function add(lines: string[], nonce: string): Promise<number> {
    let fresh = 0
    for (const line of lines) {
      if (line.trim() === '~X,' + nonce) missing = true
      const m = /^~D,([a-z0-9]+),(\d+),(\d+),(\d+),([A-Za-z0-9+/=]+)\s*$/.exec(line)
      if (m && m[1] === nonce && take(Number(m[2]), Number(m[3]), Number(m[4]), m[5])) fresh += 1
    }
    await chain
    return fresh
  }

  function restart(): void {
    open.clear()
    last = 0
  }

  async function read(input: FeedInput) {
    if (!sampler || !ready) return null
    const r = await sampler.read({ ...input, interval: FAST_MS, energy: true, sockets: true })
    const culprit = r.health.culprit ? { ...r.health.culprit, quittable: false } : null
    return { ...r, health: { ...r.health, culprit }, rate: FAST_MS }
  }

  return { add, read, restart, ready: () => ready, missing: () => missing }
}

export type Feed = ReturnType<typeof createFeed>
