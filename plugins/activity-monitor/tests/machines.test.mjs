import test from 'node:test'
import assert from 'node:assert/strict'
import { gzipSync } from 'node:zlib'
import { createMachines, DEAD_MS, HOSTS_MS, IDLE_MS, KEEP_MS, parseHosts, RETRY_MS, SETUP_RETRY_MS, STALE_MS } from '../src/machines.ts'

const SSH = { kind: 'ssh', id: 'box 1', name: 'Box', platform: 'linux', connected: true }
const SERVER = { kind: 'environment', id: 'env1', name: 'Laptop', platform: 'darwin' }
const LOCAL = { kind: 'local', id: 'local', name: 'this machine' }
const ok = (result) => ({ ok: true, result })
const frame = (seq, at = seq * 3) => [`~B,abcd1234,${seq},Darwin,${at}`, '~i,1000000', '~i,4', '~c,30,20,50,1,1,1', `~E,abcd1234,${seq}`]
const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve() }

function world(over = {}) {
  const w = {
    t: 1_000_000, hosts: [LOCAL, SSH], calls: [], clis: [], saved: over.saved ?? [], lines: frame(1), created: 0,
    workspaces: [{ id: 'here', kind: 'worktree', hostId: 'local' }, { id: 'there', kind: 'worktree', hostId: 'ssh:box%201' }],
    ...over
  }
  w.m = createMachines({
    now: () => w.t,
    nonce: () => 'abcd1234',
    load: async () => w.saved,
    save: async (list) => { w.saved = list },
    call: async (method, params) => {
      w.calls.push([method, params])
      if (method === 'workspace.list') return { workspaces: w.workspaces }
      if (method === 'terminal.create') {
        if (w.gate) await w.gate
        return { terminalId: 'term_' + ++w.created }
      }
      if (method === 'terminal.read') {
        if (!w.lines) throw new Error('action_failed')
        return { lines: w.lines }
      }
      if (method === 'terminal.close') {
        if (w.closeFails) throw new Error('unknown')
        return { closed: true }
      }
      throw new Error('unexpected ' + method)
    },
    cli: async (args) => {
      w.clis.push(args)
      const verb = args.slice(0, 2).join(' ')
      if (verb === 'host list') return w.hosts ? ok({ hosts: w.hosts }) : null
      if (verb === 'worktree list') return w.down ? { ok: false } : ok({ worktrees: [{ id: 'w1', hostId: 'local', isMainWorktree: true }] })
      if (verb === 'terminal create') return ok({ terminal: { handle: 'srv_' + ++w.created } })
      if (verb === 'terminal read') return ok({ terminal: { status: 'running', tail: w.lines } })
      if (verb === 'terminal close') return w.closeError ? { ok: false, error: { code: w.closeError } } : ok({ close: {} })
      throw new Error('unexpected ' + verb)
    }
  })
  w.of = (method) => w.calls.filter((c) => c[0] === method)
  w.verb = (verb) => w.clis.filter((a) => a.slice(0, 2).join(' ') === verb)
  w.tick = async (ms = 0) => { w.t += ms; await w.m.tick(); await flush() }
  w.see = async () => { const r = await w.m.read(); await flush(); return r.machines[0] }
  return w
}

test('an SSH machine starts one background terminal there and turns live', async (t) => {
  const w = world()
  t.after(() => w.m.stop())
  await w.see()
  assert.equal(w.of('terminal.create').length, 1)
  assert.equal(w.of('terminal.create')[0][1].workspaceId, 'there')
  assert.deepEqual(w.saved, [{ kind: 'ssh', hostId: 'box 1', terminalId: 'term_1', at: w.t }])
  await w.tick()
  const box = await w.see()
  assert.equal(box.state, 'live')
  assert.equal(box.sample.cpu, 50)
  assert.equal(w.of('terminal.create').length, 1)
})

test('a paired server is reached with --environment and read at most every five seconds', async (t) => {
  const w = world({ hosts: [LOCAL, SERVER] })
  t.after(() => w.m.stop())
  await w.see()
  await w.tick()
  await w.tick(2000)
  assert.equal(w.verb('terminal read').length, 1)
  await w.tick(3000)
  assert.equal(w.verb('terminal read').length, 2)
  assert.equal((await w.see()).state, 'live')
  for (const verb of ['worktree list', 'terminal create', 'terminal read']) {
    const args = w.verb(verb)[0]
    assert.equal(args[args.indexOf('--environment') + 1], 'env1')
  }
  assert.equal(w.calls.length, 0)
})

test('nothing is opened on a machine that is offline, has no workspace or runs Windows', async () => {
  for (const [over, state] of [
    [{ hosts: [{ ...SSH, connected: false }] }, 'offline'],
    [{ hosts: [{ ...SSH, connected: undefined }] }, 'offline'],
    [{ hosts: [{ ...SSH, platform: 'win32' }] }, 'unsupported'],
    [{ workspaces: [{ id: 'here', kind: 'worktree', hostId: 'local' }, { id: 'odd', kind: 'folder', hostId: null }] }, 'empty'],
    [{ hosts: [SERVER], down: true }, 'offline']
  ]) {
    const w = world(over)
    await w.see()
    const seen = await w.see()
    assert.equal(seen.state, state)
    assert.equal(seen.sample, null)
    assert.equal(w.created + w.verb('terminal create').length, 0)
    await w.m.stop()
  }
})

test('old numbers are hidden once a machine goes quiet, then the terminal is replaced', async (t) => {
  const w = world()
  t.after(() => w.m.stop())
  await w.see()
  await w.tick()
  w.t += STALE_MS + 1
  const quiet = await w.see()
  assert.equal(quiet.state, 'stale')
  assert.equal(quiet.sample, null)
  for (let left = DEAD_MS; left > 0; left -= 10_000) { await w.see(); await w.tick(10_000) }
  assert.equal(w.of('terminal.close').length, 1)
  assert.equal((await w.see()).state, 'failed')
  w.lines = frame(1)
  for (let left = RETRY_MS; left >= 0; left -= 10_000) { await w.see(); await w.tick(10_000) }
  assert.equal(w.created, 2)
})

test('a terminal that disappears is reported and not shown as live', async (t) => {
  const w = world()
  t.after(() => w.m.stop())
  await w.see()
  await w.tick()
  w.lines = null
  for (let i = 0; i < 3; i++) await w.tick(2000)
  const box = await w.see()
  assert.equal(box.state, 'failed')
  assert.equal(box.sample, null)
})

test('leaving the page closes every terminal, and so does a panel that stops asking', async () => {
  for (const leave of [(w) => w.m.stop(), (w) => w.tick(IDLE_MS + 1)]) {
    const w = world({ hosts: [SSH, SERVER] })
    await w.see()
    await leave(w)
    assert.equal(w.of('terminal.close').length, 1)
    assert.equal(w.verb('terminal close').length, 1)
    assert.deepEqual(w.saved, [])
    await w.tick(1000)
    assert.equal(w.created, 2)
  }
})

test('a terminal that finishes opening after you left is closed at once', async () => {
  let release
  const w = world({ gate: new Promise((resolve) => { release = resolve }) })
  await w.see()
  await w.m.stop()
  assert.equal(w.of('terminal.close').length, 0)
  release()
  await flush()
  assert.deepEqual(w.of('terminal.close').map((c) => c[1].terminalId), ['term_1'])
  assert.deepEqual(w.saved, [])
})

test('terminals left by a restart are closed on the next start', async () => {
  const w = world({ closeFails: true, saved: [{ kind: 'ssh', hostId: 'box 1', terminalId: 'old_1' }, { kind: 'server', hostId: 'env1', terminalId: 'old_2' }, { junk: 1 }] })
  await w.m.recover()
  assert.equal(w.clis[0].slice(0, 2).join(' '), 'host list')
  const closed = w.verb('terminal close')
  assert.deepEqual(closed.map((a) => a[a.indexOf('--terminal') + 1]).sort(), ['old_1', 'old_2'])
  for (const a of closed) assert.equal(a.includes('--environment'), a.includes('old_2'))
  assert.deepEqual(w.saved, [])
})

test('a machine that drops off closes its terminal and a reconnect starts again', async (t) => {
  const w = world()
  t.after(() => w.m.stop())
  await w.see()
  w.hosts = [{ ...SSH, connected: false }]
  await w.see()
  await w.tick(HOSTS_MS / 3)
  await w.see()
  await w.tick(HOSTS_MS / 3)
  await w.see()
  await w.tick(HOSTS_MS / 3 + 1)
  assert.equal((await w.see()).state, 'offline')
  assert.equal(w.of('terminal.close').length, 1)
  w.hosts = [SSH]
  for (let i = 0; i < 4; i++) { await w.see(); await w.tick(HOSTS_MS / 3 + 1) }
  assert.equal(w.created, 2)
})

test('Orca not answering is an error, not an empty list', async (t) => {
  const w = world({ hosts: null })
  t.after(() => w.m.stop())
  const r = await w.m.read()
  assert.equal(r.ready, false)
  assert.match(r.error, /Could not read/)
  assert.equal(parseHosts({ ok: false }), null)
  assert.deepEqual(parseHosts(ok({ hosts: [LOCAL, { kind: 'wsl', id: 'x' }, null] })), [])
})

test('a terminal that could not be closed is kept and closed before a new one opens there', async (t) => {
  const w = world()
  t.after(() => w.m.stop())
  await w.see()
  await w.tick()
  Object.assign(w, { lines: null, closeFails: true, closeError: 'client_disconnected' })
  for (let i = 0; i < 3; i++) await w.tick(2000)
  assert.deepEqual(w.saved.map((x) => x.terminalId), ['term_1'])
  for (let i = 0; i < 4; i++) { await w.see(); await w.tick(10_000) }
  assert.equal(w.created, 1)
  assert.equal((await w.see()).state, 'failed')
  Object.assign(w, { lines: frame(1), closeFails: false, closeError: null })
  for (let i = 0; i < 4; i++) { await w.see(); await w.tick(10_000) }
  assert.equal(w.created, 2)
  assert.deepEqual(w.saved.map((x) => x.terminalId), ['term_2'])
})

test('a leftover is forgotten once Orca says it is gone or its script must have ended', async () => {
  const left = (at) => [{ kind: 'server', hostId: 'env1', terminalId: 'old', at }]
  const gone = world({ saved: left(1_000_000), closeError: 'terminal_handle_stale' })
  await gone.m.recover()
  assert.deepEqual(gone.saved, [])
  const away = world({ saved: left(1_000_000), closeError: 'runtime_unavailable' })
  await away.m.recover()
  assert.equal(away.saved.length, 1)
  away.t += KEEP_MS
  await away.m.recover()
  assert.deepEqual(away.saved, [])
})

test('a long visit swaps the terminal before its script runs out', async (t) => {
  const w = world({ lines: frame(589) })
  t.after(() => w.m.stop())
  await w.see()
  await w.tick()
  assert.equal(w.created, 1)
  w.lines = frame(590)
  await w.tick(2000)
  assert.equal(w.of('terminal.close').length, 1)
  w.lines = frame(1)
  await w.tick(2000)
  assert.equal(w.created, 2)
  await w.tick(2000)
  assert.equal((await w.see()).state, 'live')
})

test('a machine added while the page is open shows up within ten seconds', async (t) => {
  const w = world({ hosts: [LOCAL] })
  t.after(() => w.m.stop())
  assert.equal(await w.see(), undefined)
  w.hosts = [LOCAL, SSH]
  await w.tick(10_001)
  assert.equal((await w.see()).name, 'Box')
})

test('a first workspace or a server coming back is noticed within ten seconds', async (t) => {
  const there = [{ id: 'there', kind: 'worktree', hostId: 'ssh:box%201' }]
  for (const [over, state, fix] of [[{ workspaces: [] }, 'empty', { workspaces: there }], [{ hosts: [SERVER], down: true }, 'offline', { down: false }]]) {
    const w = world(over)
    t.after(() => w.m.stop())
    await w.see()
    assert.equal((await w.see()).state, state)
    Object.assign(w, fix)
    await w.tick(SETUP_RETRY_MS)
    await w.tick()
    assert.equal((await w.see()).state, 'live')
  }
})

test('opening a machine adds one full-stats terminal and leaving closes only that one', async (t) => {
  const w = world({ hosts: [LOCAL, SERVER] })
  t.after(() => w.m.stop())
  await w.see()
  await w.tick()
  assert.equal(w.verb('terminal create').length, 1)
  const shown = await w.m.read('server:env1')
  await flush()
  assert.equal(shown.machines[0].full, 'starting')
  assert.equal(w.verb('terminal create').length, 2)
  assert.match(w.verb('terminal create')[1].join(' '), /gzipSync/)
  assert.deepEqual(w.saved.map((x) => x.full === true), [false, true])
  assert.deepEqual(await w.m.readFull('server:env1', {}), { state: 'starting' })
  await w.m.read(null)
  await flush()
  assert.equal(w.verb('terminal close').length, 1)
})

test('an SSH machine is read in full through the CLI with a cursor and stop closes everything', async () => {
  const w = world()
  await w.see()
  await w.m.read('ssh:box 1')
  await flush()
  await w.tick(2000)
  const read = w.verb('terminal read')[0]
  assert.ok(read.includes('--cursor') && !read.includes('--environment'))
  await w.m.stop()
  assert.deepEqual(w.saved, [])
  assert.equal(w.of('terminal.close').length, 2)
})

test('full stats that stop arriving are hidden instead of going stale', async (t) => {
  const w = world({ hosts: [LOCAL, SERVER] })
  t.after(() => w.m.stop())
  const cpus = (user) => [{ user, nice: 0, sys: 0, idle: 5000, irq: 0 }]
  const fast = (at, user) => ({ kind: 'fast', at, os: 'darwin', cpus: cpus(user), total: 1e9, space: { blocks: 1, bsize: 1, bavail: 1, bfree: 1 }, out: { vm_stat: 'page size of 4096 bytes\nAnonymous pages: 5.\n' } })
  const line = (id, block) => `~D,abcd1234,${id},0,1,${gzipSync(JSON.stringify(block)).toString('base64')}`
  await w.see()
  await w.m.read('server:env1')
  await flush()
  w.lines = [line(1, { kind: 'rare', at: 0 }), line(2, fast(0, 0)), line(3, fast(2000, 100))]
  await w.tick(2000)
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r))
  const live = await w.m.readFull('server:env1', {})
  assert.equal(live.sample.memory.total, 1e9)
  assert.deepEqual(await w.m.readFull('server:other', {}), { state: 'starting' })
  w.t += STALE_MS + 1
  assert.deepEqual(await w.m.readFull('server:env1', {}), { state: 'stale' })
})

test('a full view whose reader dies is reopened at once, but one that never answered waits', async (t) => {
  const w = world({ hosts: [LOCAL, SERVER] })
  t.after(() => w.m.stop())
  const beat = async (ms) => {
    w.t += ms
    await w.m.read('server:env1')
    await w.m.tick()
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r))
  }
  const full = () => w.verb('terminal create').filter((a) => /gzipSync/.test(a.join(' '))).length
  const cpus = (user) => [{ user, nice: 0, sys: 0, idle: 5000, irq: 0 }]
  const fast = (at, user) => ({ kind: 'fast', at, os: 'darwin', cpus: cpus(user), total: 1e9, space: { blocks: 1, bsize: 1, bavail: 1, bfree: 1 }, out: { vm_stat: 'page size of 4096 bytes\nAnonymous pages: 5.\n' } })
  const line = (id, block) => `~D,abcd1234,${id},0,1,${gzipSync(JSON.stringify(block)).toString('base64')}`
  await beat(0)
  w.lines = [line(1, { kind: 'rare', at: 0 }), line(2, fast(0, 0)), line(3, fast(2000, 100))]
  await beat(2000)
  assert.ok((await w.m.readFull('server:env1', {})).sample)
  w.lines = []
  for (let gone = 0; gone <= STALE_MS; gone += 2000) await beat(2000)
  await beat(2000)
  assert.equal(full(), 2)
  for (let gone = 0; gone < DEAD_MS; gone += 2000) await beat(2000)
  assert.equal(full(), 2)
  await beat(2000)
  await beat(RETRY_MS)
  assert.equal(full(), 3)
})

test('two windows share a machine without reopening it, and each closes only its own', async () => {
  const w = world({ hosts: [LOCAL, SERVER] })
  for (let i = 0; i < 10; i++) {
    await w.m.read('server:env1', 'one')
    await flush()
    await w.m.read(null, 'two')
    await w.tick(1000)
  }
  assert.equal(w.verb('terminal create').length, 2)
  await w.m.leave('two')
  assert.equal(w.saved.length, 2)
  await w.m.leave('one')
  assert.deepEqual(w.saved, [])
})

test('leaving also closes a terminal that could not be closed earlier', async () => {
  const w = world({ closeError: 'runtime_error', closeFails: true })
  await w.see()
  await w.tick()
  w.hosts = [LOCAL, { ...SSH, connected: false }]
  await w.tick(HOSTS_MS + 1)
  assert.equal(w.saved.length, 1)
  w.closeError = null
  w.closeFails = false
  await w.m.stop()
  assert.deepEqual(w.saved, [])
})
