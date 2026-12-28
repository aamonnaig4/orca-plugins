import { collectorCommand, FULL_MS } from './collector.ts'
import { createFeed, type Feed, type FeedInput } from './feed.ts'
import { parseFrames, sampleOf, type RemoteFrame, type RemoteSample } from './remote.ts'
import { MAX_FRAMES, remoteScript } from './remote-script.ts'

export type MachineState = 'starting' | 'live' | 'offline' | 'empty' | 'unsupported' | 'stale' | 'failed'
export type MachineView = { id: string; name: string; kind: 'ssh' | 'server'; platform: string | null; state: MachineState; sample: RemoteSample | null; full?: MachineState | 'summary' }
export type MachinesView = { ready: boolean; error: string; machines: MachineView[] }

type Call = (method: string, params: Record<string, unknown>) => Promise<unknown>
type Cli = (args: string[], timeoutMs?: number) => Promise<unknown>
type Saved = { kind: 'ssh' | 'server'; hostId: string; terminalId: string; at: number; full?: boolean }
type Lease = { open: string | null; at: number }
type Host = { id: string; hostId: string; name: string; kind: 'ssh' | 'server'; platform: string | null; connected: boolean }
type Entry = {
  host: Host
  state: MachineState
  terminalId: string | null
  nonce: string
  frames: RemoteFrame[]
  freshAt: number
  startedAt: number
  retryAt: number
  readAt: number
  misses: number
  busy: boolean
  feed: Feed | null
  cursor: number
}

export type MachinesDeps = {
  call: Call
  cli: Cli
  load(): Promise<unknown>
  save(list: Saved[]): Promise<unknown>
  now?: () => number
  nonce?: () => string
  log?: (text: string) => void
}

export const TICK_MS = 2000
export const IDLE_MS = 15_000
export const HOSTS_MS = 10_000
export const SERVER_READ_MS = 5000
export const FULL_READ_MS = 1500
export const FULL_RENEW_MS = FULL_MS - 60_000
export const RETRY_MS = 30_000
export const SETUP_RETRY_MS = 10_000
export const STALE_MS = 20_000
export const DEAD_MS = 60_000
const CREATE_TIMEOUT_MS = 30_000
const READ_LINES = 400
const KEEP_FRAMES = 5
const MAX_MISSES = 3
const RENEW_AT = MAX_FRAMES - 10
export const KEEP_MS = 60 * 60_000
const GONE = new Set(['terminal_handle_stale', 'terminal_not_found', 'terminal_exited', 'terminal_gone', 'tab_not_found'])
const FULL_READ_LINES = 2000
const FULL_READ_PAGES = 4
const TITLE = 'Activity Monitor stats'

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {})
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)
const rows = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.map(obj) : [])

function resultOf(raw: unknown): Record<string, unknown> | null {
  const r = obj(raw)
  return r.ok === true ? obj(r.result) : null
}

export function parseHosts(raw: unknown): Host[] | null {
  const result = resultOf(raw)
  if (!result || !Array.isArray(result.hosts)) return null
  const out: Host[] = []
  for (const h of rows(result.hosts)) {
    const hostId = str(h.id)
    if (!hostId || (h.kind !== 'ssh' && h.kind !== 'environment')) continue
    const kind = h.kind === 'ssh' ? 'ssh' : 'server'
    out.push({ id: kind + ':' + hostId, hostId, name: (str(h.name) ?? hostId).slice(0, 80), kind, platform: str(h.platform), connected: kind === 'server' || h.connected === true })
  }
  return out
}

function parseSaved(raw: unknown): Saved[] {
  return rows(raw).flatMap((r) => {
    const hostId = str(r.hostId)
    const terminalId = str(r.terminalId)
    return hostId && terminalId && (r.kind === 'ssh' || r.kind === 'server') ? [{ kind: r.kind, hostId, terminalId, at: typeof r.at === 'number' ? r.at : 0, ...(r.full === true ? { full: true } : {}) }] : []
  })
}

export function createMachines(deps: MachinesDeps) {
  const now = deps.now ?? Date.now
  const nonce = deps.nonce ?? (() => (Math.random().toString(36).slice(2) + '00000000').slice(0, 8))
  const log = deps.log ?? (() => undefined)
  const entries = new Map<string, Entry>()
  const owned = new Map<string, Saved>()
  let timer: ReturnType<typeof setInterval> | null = null
  let hostsAt = -Infinity
  let listing: Promise<void> | null = null
  let ready = false
  let error = ''
  let watching = false
  const deep = new Map<string, Entry>()
  const leases = new Map<string, Lease>()

  function blank(host: Host, feed: Feed | null): Entry {
    return { host, state: 'starting', terminalId: null, nonce: '', frames: [], freshAt: 0, startedAt: 0, retryAt: 0, readAt: 0, misses: 0, busy: false, feed, cursor: 0 }
  }

  function current(entry: Entry): boolean {
    return watching && (entry.feed ? deep.get(entry.host.id) === entry : entries.get(entry.host.id) === entry)
  }

  function live(): Lease[] {
    for (const [client, lease] of leases) if (now() - lease.at > IDLE_MS) leases.delete(client)
    return [...leases.values()]
  }

  function settle(): Promise<unknown> {
    const wanted = new Set(live().map((lease) => lease.open))
    const closing: Promise<unknown>[] = []
    for (const [id, entry] of deep) {
      if (wanted.has(id) && entries.has(id)) continue
      deep.delete(id)
      closing.push(drop(entry))
    }
    for (const id of wanted) {
      const entry = id ? entries.get(id) : undefined
      if (!entry || deep.has(entry.host.id)) continue
      const full = blank(entry.host, createFeed(now))
      deep.set(entry.host.id, full)
      void step(full)
    }
    return Promise.all(closing)
  }

  function persist(): Promise<unknown> {
    return deps.save([...owned.values()]).catch(() => undefined)
  }

  async function close(saved: Saved): Promise<boolean> {
    const env = saved.kind === 'server' ? ['--environment', saved.hostId] : []
    let done = false
    if (saved.kind === 'ssh') done = await deps.call('terminal.close', { terminalId: saved.terminalId }).then(() => true, () => false)
    if (!done) {
      const raw = await deps.cli(['terminal', 'close', ...env, '--terminal', saved.terminalId, '--json']).catch(() => null)
      done = resultOf(raw) !== null || GONE.has(String(obj(obj(raw).error).code))
    }
    if (!done && now() - saved.at < KEEP_MS) {
      log('could not close the stats terminal on ' + saved.hostId + ' yet')
      return false
    }
    owned.delete(saved.terminalId)
    await persist()
    return true
  }

  function drop(entry: Entry): Promise<unknown> {
    const saved = entry.terminalId ? owned.get(entry.terminalId) : undefined
    entry.terminalId = null
    entry.frames = []
    entry.misses = 0
    return saved ? close(saved) : Promise.resolve()
  }

  async function refreshHosts(): Promise<void> {
    const hosts = parseHosts(await deps.cli(['host', 'list', '--json']).catch(() => null))
    hostsAt = now()
    if (!hosts) {
      error = 'Could not read your machines from Orca'
      return
    }
    error = ''
    ready = true
    const seen = new Set(hosts.map((h) => h.id))
    for (const [id, entry] of entries) {
      if (seen.has(id)) continue
      entries.delete(id)
      void drop(entry)
    }
    for (const host of hosts) {
      const entry = entries.get(host.id)
      if (!entry) entries.set(host.id, blank(host, null))
      else entry.host = host
      const full = deep.get(host.id)
      if (full) full.host = host
    }
  }

  function listHosts(): Promise<void> {
    if (!listing) listing = refreshHosts().finally(() => { listing = null })
    return listing
  }

  async function findWorkspace(host: Host): Promise<string | null | undefined> {
    if (host.kind === 'ssh') {
      const list = obj(await deps.call('workspace.list', {}).catch(() => null)).workspaces
      if (!Array.isArray(list)) return undefined
      const want = 'ssh:' + encodeURIComponent(host.hostId)
      const mine = rows(list).filter((w) => w.hostId === want)
      return str((mine.find((w) => w.kind === 'folder') ?? mine[0])?.id)
    }
    const result = resultOf(await deps.cli(['worktree', 'list', '--environment', host.hostId, '--limit', '100', '--json']).catch(() => null))
    if (!result || !Array.isArray(result.worktrees)) return undefined
    const mine = rows(result.worktrees).filter((w) => w.hostId === 'local' && w.isArchived !== true)
    return str((mine.find((w) => w.isMainWorktree === true) ?? mine[0])?.id)
  }

  async function open(host: Host, workspaceId: string, command: string): Promise<string | null> {
    if (host.kind === 'ssh') return str(obj(await deps.call('terminal.create', { workspaceId, title: TITLE, command })).terminalId)
    const result = resultOf(await deps.cli(['terminal', 'create', '--environment', host.hostId, '--worktree', 'id:' + workspaceId, '--title', TITLE, '--command', command, '--json'], CREATE_TIMEOUT_MS))
    return str(obj(result?.terminal).handle)
  }

  async function start(entry: Entry): Promise<void> {
    const { host } = entry
    entry.retryAt = now() + RETRY_MS
    const workspaceId = await findWorkspace(host)
    if (workspaceId === undefined) {
      entry.state = host.kind === 'server' ? 'offline' : 'failed'
      if (host.kind === 'server') entry.retryAt = now() + SETUP_RETRY_MS
      return
    }
    if (workspaceId === null) {
      entry.state = 'empty'
      entry.retryAt = now() + SETUP_RETRY_MS
      return
    }
    const left = [...owned.values()].filter((saved) => saved.kind === host.kind && saved.hostId === host.hostId && saved.full === (entry.feed ? true : undefined))
    if ((await Promise.all(left.map(close))).includes(false)) {
      entry.state = 'failed'
      return
    }
    if (!current(entry)) return
    entry.state = 'starting'
    const tag = nonce()
    const terminalId = await open(host, workspaceId, entry.feed ? collectorCommand(tag) : remoteScript(tag)).catch(() => null)
    if (!terminalId) {
      entry.state = 'failed'
      return
    }
    const saved: Saved = { kind: host.kind, hostId: host.hostId, terminalId, at: now(), ...(entry.feed ? { full: true } : {}) }
    owned.set(terminalId, saved)
    await persist()
    if (!current(entry)) {
      await close(saved)
      return
    }
    entry.terminalId = terminalId
    entry.nonce = tag
    entry.frames = []
    entry.misses = 0
    entry.startedAt = now()
    entry.freshAt = 0
    entry.readAt = 0
    entry.cursor = 0
    entry.feed?.restart()
  }

  async function readLines(host: Host, terminalId: string): Promise<string[] | null> {
    if (host.kind === 'ssh') {
      const lines = obj(await deps.call('terminal.read', { terminalId, maxLines: READ_LINES }).catch(() => null)).lines
      return Array.isArray(lines) ? lines.map(String) : null
    }
    const result = resultOf(await deps.cli(['terminal', 'read', '--environment', host.hostId, '--terminal', terminalId, '--limit', String(READ_LINES), '--json']).catch(() => null))
    const terminal = obj(result?.terminal)
    return Array.isArray(terminal.tail) && terminal.status !== 'exited' ? terminal.tail.map(String) : null
  }

  async function readNew(entry: Entry, terminalId: string): Promise<string[] | null> {
    const env = entry.host.kind === 'server' ? ['--environment', entry.host.hostId] : []
    const lines: string[] = []
    for (let page = 0; page < FULL_READ_PAGES; page++) {
      const raw = await deps.cli(['terminal', 'read', ...env, '--terminal', terminalId, '--cursor', String(entry.cursor), '--limit', String(FULL_READ_LINES), '--json']).catch(() => null)
      const terminal = obj(resultOf(raw)?.terminal)
      if (!Array.isArray(terminal.tail) || terminal.status === 'exited') return null
      if (entry.terminalId !== terminalId) return null
      lines.push(...terminal.tail.map(String))
      const next = Number(terminal.nextCursor)
      if (!Number.isInteger(next) || next <= entry.cursor) break
      entry.cursor = next
      if (terminal.limited !== true) break
    }
    return lines
  }

  async function pullFull(entry: Entry, feed: Feed, terminalId: string): Promise<void> {
    if (now() - entry.readAt < FULL_READ_MS) return
    entry.readAt = now()
    const lines = await readNew(entry, terminalId)
    if (entry.terminalId !== terminalId) return
    entry.misses = lines ? 0 : entry.misses + 1
    if (lines && (await feed.add(lines, entry.nonce))) {
      entry.freshAt = now()
      if (feed.ready()) entry.state = 'live'
    }
    if (entry.terminalId !== terminalId) return
    if (feed.missing()) {
      entry.state = 'failed'
      entry.retryAt = Infinity
      await drop(entry)
    } else if (now() - entry.startedAt > FULL_RENEW_MS) {
      entry.retryAt = 0
      await drop(entry)
    } else if (entry.freshAt && (entry.misses >= MAX_MISSES || now() - entry.freshAt > STALE_MS)) {
      entry.state = 'starting'
      entry.retryAt = 0
      await drop(entry)
    } else if (entry.misses >= MAX_MISSES || now() - entry.startedAt > DEAD_MS) {
      entry.state = 'failed'
      entry.retryAt = now() + RETRY_MS
      await drop(entry)
    }
  }

  async function pull(entry: Entry): Promise<void> {
    const terminalId = entry.terminalId
    if (!terminalId) return
    if (entry.feed) return pullFull(entry, entry.feed, terminalId)
    if (entry.host.kind === 'server' && now() - entry.readAt < SERVER_READ_MS) return
    entry.readAt = now()
    const lines = await readLines(entry.host, terminalId)
    if (entry.terminalId !== terminalId) return
    if (!lines) entry.misses += 1
    else {
      entry.misses = 0
      const fresh = parseFrames(lines, entry.nonce, entry.frames[entry.frames.length - 1]?.seq ?? 0)
      if (fresh.length) {
        entry.frames = [...entry.frames, ...fresh].slice(-KEEP_FRAMES)
        entry.freshAt = now()
        entry.state = 'live'
        if (fresh[fresh.length - 1].seq >= RENEW_AT) {
          entry.state = 'starting'
          entry.retryAt = 0
          await drop(entry)
          return
        }
      }
    }
    if (entry.misses >= MAX_MISSES || now() - (entry.freshAt || entry.startedAt) > DEAD_MS) {
      entry.state = 'failed'
      entry.retryAt = now() + RETRY_MS
      await drop(entry)
    }
  }

  async function step(entry: Entry): Promise<void> {
    if (entry.busy) return
    entry.busy = true
    try {
      if (entry.host.platform === 'win32') entry.state = 'unsupported'
      else if (!entry.host.connected) {
        entry.state = 'offline'
        entry.retryAt = 0
        await drop(entry)
      } else if (entry.terminalId) await pull(entry)
      else if (now() >= entry.retryAt) await start(entry)
    } catch (e: unknown) {
      entry.state = 'failed'
      log('stats from ' + entry.host.name + ' failed: ' + (e instanceof Error ? e.message : String(e)))
    } finally {
      entry.busy = false
    }
  }

  async function tick(): Promise<void> {
    if (!watching) return
    if (!live().length) return stop()
    if (now() - hostsAt > HOSTS_MS) await listHosts()
    if (!watching) return
    void settle()
    await Promise.all([...entries.values(), ...deep.values()].map(step))
  }

  function fullState(entry: Entry): MachineState | 'summary' {
    if (entry.feed?.missing()) return 'summary'
    return entry.state === 'live' && now() - entry.freshAt > STALE_MS ? 'stale' : entry.state
  }

  async function readFull(id: string, input: FeedInput) {
    const entry = deep.get(id)
    const state = entry ? fullState(entry) : 'starting'
    const stats = state === 'live' ? await entry?.feed?.read(input) : null
    return stats ?? { state }
  }

  function view(entry: Entry): MachineView {
    const { id, name, kind, platform } = entry.host
    const full = deep.get(id)
    const old = entry.state === 'live' && now() - entry.freshAt > STALE_MS
    const state = old ? 'stale' : entry.state
    return { id, name, kind, platform: entry.frames[0]?.platform ?? platform, state, sample: state === 'live' ? sampleOf(entry.frames) : null, ...(full ? { full: fullState(full) } : {}) }
  }

  async function read(open: string | null = null, client = ''): Promise<MachinesView> {
    leases.set(client, { open, at: now() })
    if (!watching) {
      watching = true
      hostsAt = -Infinity
      timer = setInterval(() => void tick(), TICK_MS)
      await listHosts()
      void tick()
    }
    void settle()
    return { ready, error, machines: [...entries.values()].map(view) }
  }

  async function leave(client: string): Promise<void> {
    leases.delete(client)
    if (live().length) await settle()
    else await stop()
  }

  async function stop(): Promise<void> {
    watching = false
    if (timer) clearInterval(timer)
    timer = null
    leases.clear()
    const mine = [...owned.values()]
    const closed = settle()
    await Promise.all([closed, ...[...entries.values()].map((entry) => {
      entry.state = 'starting'
      entry.retryAt = 0
      return drop(entry)
    })])
    await Promise.all(mine.filter((saved) => owned.has(saved.terminalId)).map(close))
  }

  async function recover(): Promise<void> {
    const left = parseSaved(await deps.load().catch(() => null))
    if (!left.length) return
    await deps.cli(['host', 'list', '--json']).catch(() => null)
    for (const saved of left) if (!owned.has(saved.terminalId)) owned.set(saved.terminalId, saved)
    await Promise.all(left.map(close))
  }

  return { read, readFull, leave, stop, tick, recover }
}
