import { linuxDefaultIface, memoryFrom, parseDiskstats, parseMeminfo, parseNetstat, parseProcNetDev, parseVmStat } from './parse.ts'

export type TopProc = { pid: number; name: string; value: number }
export type Io = { rx: number; tx: number }
export type RemoteFrame = {
  seq: number
  at: number
  platform: 'darwin' | 'linux'
  cores: number | null
  busy: number | null
  ticks: { busy: number; all: number } | null
  memory: { used: number; total: number } | null
  net: Io | null
  io: { read: number; write: number; devices: number } | null
  disk: { used: number; total: number; free: number } | null
  byCpu: TopProc[]
  byMem: TopProc[]
}
export type RemoteSample = {
  cpu: number | null
  cores: number | null
  memory: { used: number; total: number } | null
  net: { down: number | null; up: number | null } | null
  disk: { used: number; total: number; free: number; read: number | null; write: number | null } | null
  byCpu: TopProc[]
  byMem: TopProc[]
}

const NAME_MAX = 60
const TOP = 8

const finite = (n: number) => Number.isFinite(n) && n >= 0

function unwrap(lines: string[]): string[] {
  const out: string[] = []
  for (const raw of lines) {
    const line = String(raw).trimEnd()
    if (line.startsWith('~') || !out.length) out.push(line)
    else out[out.length - 1] += line
  }
  return out
}

function percent(n: number): number | null {
  return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : null
}

function procRows(rows: string[], pick: (cols: string[]) => number): TopProc[] {
  const out: TopProc[] = []
  for (const row of rows) {
    const cols = row.trim().split(' ')
    const pid = Number(cols[0])
    const value = pick(cols)
    const name = cols.slice(3).join(' ').slice(0, NAME_MAX)
    if (Number.isInteger(pid) && pid > 0 && finite(value) && name) out.push({ pid, name, value })
  }
  return out.slice(0, TOP)
}

function linuxTop(rows: string[]): TopProc[] {
  let head = -1
  rows.forEach((row, i) => { if (/^ *PID USER /.test(row)) head = i })
  if (head < 0) return []
  const cols = rows[head].trim().split(' ')
  const cpu = cols.indexOf('%CPU')
  const name = cols.indexOf('COMMAND')
  if (cpu < 0 || name < 0) return []
  const out: TopProc[] = []
  for (const row of rows.slice(head + 1)) {
    const parts = row.trim().split(' ')
    const pid = Number(parts[0])
    const value = Number(parts[cpu])
    const label = parts.slice(name).join(' ').slice(0, NAME_MAX)
    if (Number.isInteger(pid) && pid > 0 && finite(value) && label) out.push({ pid, name: label, value })
  }
  return out.slice(0, TOP)
}

function diskFrom(row: string | undefined): RemoteFrame['disk'] {
  const m = / (\d+) (\d+) (\d+) \d+% /.exec(row ?? '')
  if (!m || !Number(m[1])) return null
  return { total: Number(m[1]) * 1024, used: Number(m[2]) * 1024, free: Number(m[3]) * 1024 }
}

function macIo(rows: string[]): RemoteFrame['io'] {
  let read = 0
  let write = 0
  let devices = 0
  for (const row of rows) {
    const m = /^Bytes \((Read|Write)\)"?=(\d+)$/.exec(row.trim())
    if (!m) continue
    if (m[1] === 'Read') {
      read += Number(m[2])
      devices += 1
    } else write += Number(m[2])
  }
  return devices ? { read, write, devices } : null
}

function linuxTicks(row: string | undefined): RemoteFrame['ticks'] {
  const f = (row ?? '').trim().split(' ')
  if (f[0] !== 'cpu') return null
  const n = f.slice(1, 9).map(Number)
  if (n.length < 5 || !n.every(finite)) return null
  const all = n.reduce((a, b) => a + b, 0)
  return { busy: all - n[3] - n[4], all }
}

function toFrame(seq: number, kernel: string, at: number, rows: Map<string, string[]>): RemoteFrame | null {
  const get = (tag: string) => rows.get(tag) ?? []
  const base = { seq, at, disk: diskFrom(get('d')[0]), byMem: procRows(get('m'), (c) => Number(c[2]) * 1024) }
  if (kernel === 'Darwin') {
    const total = Number(get('i')[0])
    const cores = Number(get('i')[1])
    const pages = parseVmStat(get('v').join('\n'))
    const memory = total > 0 && pages['Anonymous pages'] ? memoryFrom(pages, total) : null
    const load = get('c').length ? get('c')[0].trim().split(' ') : []
    return {
      ...base,
      platform: 'darwin',
      cores: cores > 0 ? cores : null,
      busy: load.length >= 3 ? percent(100 - Number(load[2])) : null,
      ticks: null,
      memory: memory ? { used: memory.used, total: memory.total } : null,
      net: parseNetstat(get('n').slice(0, 1).join('\n'), null),
      io: macIo(get('o')),
      byCpu: procRows(get('t'), (c) => Number(c[1]))
    }
  }
  if (kernel !== 'Linux') return null
  const cores = Number(get('i')[0])
  const { memory } = parseMeminfo(get('v').map((r) => r.trim()).join('\n'))
  const dev = get('n').join('\n')
  const iface = linuxDefaultIface('\n' + get('r').join('\n'))
  return {
    ...base,
    platform: 'linux',
    cores: cores > 0 ? cores : null,
    busy: null,
    ticks: linuxTicks(get('c')[0]),
    memory: memory.total > 0 ? { used: memory.used, total: memory.total } : null,
    net: (iface ? parseProcNetDev(dev, iface) : null) ?? parseProcNetDev(dev, null),
    io: parseDiskstats(get('o').join('\n')),
    byCpu: linuxTop(get('t'))
  }
}

export function parseFrames(lines: string[], nonce: string, after = 0): RemoteFrame[] {
  const out: RemoteFrame[] = []
  let open: { seq: number; kernel: string; at: number; rows: Map<string, string[]> } | null = null
  for (const line of unwrap(lines)) {
    const begin = /^~B,([a-z0-9]+),(\d+),(\w+),(\d+)$/.exec(line)
    if (begin) {
      open = begin[1] === nonce ? { seq: Number(begin[2]), kernel: begin[3], at: Number(begin[4]), rows: new Map() } : null
      continue
    }
    const end = /^~E,([a-z0-9]+),(\d+)$/.exec(line)
    if (end) {
      if (open && end[1] === nonce && Number(end[2]) === open.seq && open.seq > after) {
        const frame = toFrame(open.seq, open.kernel, open.at, open.rows)
        if (frame) out.push(frame)
      }
      open = null
      continue
    }
    const row = /^~([a-z]),(.*)$/.exec(line)
    if (!open || !row) continue
    const list = open.rows.get(row[1]) ?? []
    list.push(row[2].replace(/,/g, ' '))
    open.rows.set(row[1], list)
  }
  return out
}

function perSecond(before: number | undefined, now: number, seconds: number): number | null {
  if (before === undefined || seconds <= 0 || now < before) return null
  return (now - before) / seconds
}

export function sampleOf(frames: RemoteFrame[]): RemoteSample | null {
  const now = frames[frames.length - 1]
  if (!now) return null
  const first = frames[0]
  const seconds = now.at - first.at
  const last = frames[frames.length - 2]
  let cpu = now.busy
  if (cpu === null && now.ticks && last?.ticks && now.ticks.all > last.ticks.all) {
    cpu = percent(((now.ticks.busy - last.ticks.busy) / (now.ticks.all - last.ticks.all)) * 100)
  }
  const sameDisks = first.io && now.io && first.io.devices === now.io.devices ? first.io : null
  return {
    cpu,
    cores: now.cores,
    memory: now.memory,
    net: now.net ? { down: perSecond(first.net?.rx, now.net.rx, seconds), up: perSecond(first.net?.tx, now.net.tx, seconds) } : null,
    disk: now.disk
      ? { ...now.disk, read: now.io ? perSecond(sameDisks?.read, now.io.read, seconds) : null, write: now.io ? perSecond(sameDisks?.write, now.io.write, seconds) : null }
      : null,
    byCpu: now.byCpu,
    byMem: now.byMem
  }
}
