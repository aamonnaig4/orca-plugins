import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { gzipSync } from 'node:zlib'
import os from 'node:os'
import { collectorCommand, MAC_PLAN } from '../src/collector.ts'
import { createFeed } from '../src/feed.ts'

const GB = 1024 ** 3
const SKEW = 3_600_000
const pages = 'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages wired down: 65536.\nAnonymous pages: 131072.\nPages purgeable: 0.\nPages occupied by compressor: 0.\nFile-backed pages: 10.\n'
const cpu = (user, idle) => ({ user, nice: 0, sys: 0, idle, irq: 0 })
const key = (tier, i) => MAC_PLAN[tier][i].join(' ')
const rare = (at) => ({ kind: 'rare', at, out: { [key('rare', 0)]: '1\n', [key('rare', 1)]: '1\n', [key('rare', 3)]: 'interface: en0\n' } })
const fast = (at, busy, rx) => ({
  kind: 'fast', at, os: 'darwin', cpus: [cpu(busy, 10_000 - busy), cpu(0, 10_000)], total: 48 * GB, space: { blocks: 100, bsize: 1024, bavail: 40, bfree: 50 },
  out: { vm_stat: pages, 'netstat -ibn': `Name Mtu Network Address Ipkts Ierrs Ibytes Opkts Oerrs Obytes Coll\nen0 1500 <Link#1> aa:bb 1 0 ${rx} 1 0 0 0\n` }
})
const procs = (at) => ({ kind: 'procs', at, out: { [key('procs', 0)]: '  7     1  12.5  2048 sam 0:01.00 Mon Dec 28 08:00:00 2026 node\n' } })

function lines(id, block, nonce = 'abcd1234', size = 50) {
  const parts = gzipSync(JSON.stringify(block)).toString('base64').match(new RegExp(`.{1,${size}}`, 'g'))
  return parts.map((p, i) => `~D,${nonce},${id},${i},${parts.length},${p}`)
}
const ask = { procs: true, details: true, span: 60 }

async function started(clock = () => 1_000_000) {
  const feed = createFeed(clock)
  await feed.add([...lines(1, rare(SKEW)), ...lines(2, fast(SKEW, 0, 0))], 'abcd1234')
  return feed
}

test('full stats use the other machine and never this one', async () => {
  const feed = await started()
  assert.equal(await feed.read(ask), null)
  await feed.add([...lines(3, procs(SKEW + 1900)), ...lines(4, fast(SKEW + 2000, 1000, 4000))], 'abcd1234')
  const r = await feed.read(ask)
  assert.equal(r.sample.cores.length, 2)
  assert.equal(r.sample.memory.total, 48 * GB)
  assert.notEqual(r.sample.memory.total, os.totalmem())
  assert.equal(r.sample.memory.used, 196608 * 16384)
  assert.equal(r.sample.net.down, null)
  assert.equal(r.sample.disk.free, 40 * 1024)
  assert.equal(r.sample.at, 1_002_000)
  assert.deepEqual(r.procs.map((p) => [p.pid, p.name, p.cpu]), [[7, 'node', 12.5]])
})

test('two readings that arrive together both count and a repeated one does not', async () => {
  const feed = await started()
  const second = lines(4, fast(SKEW + 4000, 2000, 12_000))
  await feed.add([...lines(3, fast(SKEW + 2000, 1000, 4000)), ...second], 'abcd1234')
  const r = await feed.read(ask)
  assert.equal(r.history.length, 2)
  assert.equal(r.sample.net.down, 4000)
  assert.equal(await feed.add(second, 'abcd1234'), 0)
  assert.equal((await feed.read(ask)).history.length, 2)
})

test('missing, damaged, interleaved and foreign lines are handled', async () => {
  const feed = await started()
  const a = lines(3, fast(SKEW + 2000, 1000, 1))
  const b = lines(4, procs(SKEW + 2000))
  assert.equal(await feed.add([...a.slice(1), 'noise', ...lines(9, fast(SKEW, 1, 1), 'otherone')], 'abcd1234'), 0)
  assert.equal(await feed.add([b[0], a[0], ...b.slice(1)], 'abcd1234'), 1)
  assert.equal((await feed.read(ask)).procs.length, 1)
  assert.equal(await feed.add(['~D,abcd1234,5,0,1,AAAA', ...lines(6, { kind: 'fast', at: 1, cpus: 'x' }), ...lines(7, { ...fast(SKEW + 4000, 1, 1), out: {} })], 'abcd1234'), 1)
  assert.equal((await feed.read(ask)).history.length, 1)
})

test('nothing on another machine can be quit', async () => {
  const feed = await started()
  await feed.add([...lines(3, procs(SKEW)), ...lines(4, fast(SKEW + 2000, 1, 1))], 'abcd1234')
  const { health } = await feed.read(ask)
  assert.ok(!health.culprit || health.culprit.quittable === false)
})

test('a machine without Orca or Node says so', async () => {
  const feed = createFeed()
  await feed.add(['~X,abcd1234'], 'abcd1234')
  assert.ok(feed.missing())
})

test('the collector fits in one Orca command, survives the shell and runs', { skip: process.platform === 'win32' }, () => {
  const command = collectorCommand('abcd1234')
  assert.ok(command.length <= 4096, String(command.length))
  assert.throws(() => collectorCommand("a'; rm"))
  assert.doesNotThrow(() => execFileSync('sh', ['-n', '-c', command]))
  const program = /sh '(const [\s\S]*)' abcd1234 '/.exec(command)[1]
  assert.ok(!program.includes("'"))
  assert.doesNotThrow(() => new Function('require', 'process', program))
})

test('Linux readings go through the Linux parsers', async () => {
  const feed = createFeed(() => 1_000_000)
  const stat = (ticks) => `9 (postgres) S 1 9 9 0 -1 4194304 1 0 0 0 ${ticks} 0 0 0 20 0 3 0 500 1000 256 0 0 0`
  const linux = (at, busy, rx) => ({
    kind: 'fast', at, os: 'linux', cpus: [cpu(busy, 10_000 - busy)], total: 8 * GB, space: { blocks: 10, bsize: 4096, bavail: 4, bfree: 5 }, out: {}, dirs: {},
    files: {
      '/proc/meminfo': 'MemTotal: 8388608 kB\nMemFree: 1048576 kB\nMemAvailable: 4194304 kB\nBuffers: 0 kB\nCached: 0 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n',
      '/proc/net/route': 'Iface\tDestination\tGateway\tFlags\neth0\t00000000\t0100000A\t0003\t0\t0\t0\t00000000\n',
      '/proc/net/dev': `Inter-| Receive\n face |bytes\n  eth0: ${rx} 1 0 0 0 0 0 0 0 1 0 0 0 0 0 0\n`
    }
  })
  const list = (at, ticks) => ({ kind: 'procs', at, dirs: { '/proc': ['9', 'self'] }, files: { '/proc/9/stat': stat(ticks) } })
  const first = { kind: 'rare', at: 0, out: { 'getconf CLK_TCK': '100', 'getconf PAGESIZE': '4096' } }
  await feed.add([first, linux(0, 0, 0), list(0, 0), linux(2000, 1000, 0)].flatMap((b, i) => lines(i + 1, b)), 'abcd1234')
  await feed.read(ask)
  await feed.add([list(4000, 200), linux(4000, 3000, 6000)].flatMap((b, i) => lines(i + 5, b)), 'abcd1234')
  const r = await feed.read(ask)
  assert.equal(r.sample.memory.total, 8 * GB)
  assert.equal(r.sample.net.down, 3000)
  assert.equal(r.sample.net.iface, 'eth0')
  assert.equal(r.procs[0].name, 'postgres')
})

test('one damaged line does not block later readings, and a clock change is followed', async () => {
  let now = 1_000_000
  const feed = await started(() => now)
  await feed.add(['~D,abcd1234,99999,0,1,AAAA'], 'abcd1234')
  assert.equal(await feed.add(lines(3, fast(SKEW + 2000, 1, 1)), 'abcd1234'), 1)
  now += 4000
  await feed.add(lines(4, fast(SKEW - 600_000, 2, 2)), 'abcd1234')
  assert.equal((await feed.read(ask)).sample.at, now)
})
