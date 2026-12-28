import test from 'node:test'
import assert from 'node:assert/strict'
import { mountWorker } from 'orca/testing'
import * as main from '../src/worker.ts'
import '../panel/format.js'
import '../panel/machines.js'

const M = globalThis.AMMachines
const ctx = (over = {}) => ({ local: { total: 12, memory: { used: 5, total: 10 } }, remote: { ready: true, error: '', machines: [] }, error: '', open: null, meter: (p) => `<i>${p}</i>`, icon: () => '', ...over })
const sample = { cpu: 40, cores: 8, memory: { used: 4 * 1024 ** 3, total: 16 * 1024 ** 3 }, net: { down: null, up: 1000 }, disk: { used: 4e11, free: 6e11, total: 1e12, read: null, write: null }, byCpu: [{ pid: 7, name: '<img onerror=x>', value: 187.5 }], byMem: [] }
const box = (over = {}) => ({ id: 'ssh:box', name: '<b>Box</b>', kind: 'ssh', platform: 'linux', state: 'live', sample, ...over })
const withBox = (over, open = null) => ctx({ remote: { ready: true, error: '', machines: [box(over)] }, open })

test('the list shows this computer and explains itself when there is no other machine', () => {
  const html = M.view(ctx())
  assert.match(html, /This computer/)
  assert.match(html, /On the other computer/)
  assert.match(html, /Connections work one way/)
})

test('the steps to add a machine stay one click away once there is one', () => {
  const list = M.view(withBox())
  assert.match(list, /data-machine="add"/)
  assert.ok(!list.includes('On the other computer'))
  const page = M.view(withBox({}, 'add'))
  assert.match(page, /On the other computer/)
  assert.match(page, /data-mback/)
})

test('a machine that is not connected says where to connect it', () => {
  assert.match(M.view(withBox({ state: 'offline', sample: null }, 'ssh:box')), /Settings → SSH hosts/)
  assert.match(M.view(withBox({ state: 'offline', sample: null, kind: 'server' }, 'ssh:box')), /Settings → Remote Orca Servers/)
})

test('machine and process names are escaped', () => {
  const html = M.view(withBox()) + M.view(withBox({}, 'ssh:box'))
  assert.ok(!html.includes('<b>Box</b>') && !html.includes('<img'))
  assert.match(html, /&lt;img onerror=x&gt;/)
})

test('a machine without fresh numbers says why and shows none', () => {
  for (const [state, text] of [['offline', 'Not connected'], ['empty', 'No workspace'], ['stale', 'Not responding'], ['unsupported', 'Not supported'], ['failed', 'No stats']]) {
    for (const open of [null, 'ssh:box']) {
      const html = M.view(withBox({ state, sample: null }, open))
      assert.ok(html.includes(text), state)
      assert.ok(!html.includes('40%'))
    }
  }
})

test('a process on another machine can never be quit from here', () => {
  const html = M.view(withBox({}, 'ssh:box'))
  assert.match(html, /187\.5%/)
  assert.ok(!/data-(pid|quit|force|explain|pq)/.test(html))
})

test('the CLI is never the Linux screen reader', () => {
  assert.deepEqual(main.cliNames('linux', undefined), ['orca-ide'])
  assert.deepEqual(main.cliNames('linux', '/opt/x/orca-ide'), ['/opt/x/orca-ide', 'orca-ide'])
  assert.equal(main.cliNames('darwin', undefined)[0], 'orca')
})

test('the worker answers the machines page through Orca and opens nothing before it is asked', async () => {
  const runs = []
  main.seams.run = async (command, args) => {
    runs.push(args.join(' '))
    return JSON.stringify({ ok: true, result: { hosts: [{ kind: 'local', id: 'local', name: 'this machine' }] } })
  }
  const worker = await mountWorker(main)
  assert.deepEqual(runs, [])
  assert.deepEqual(await worker.request('machines.read'), { ready: true, error: '', machines: [] })
  assert.deepEqual(runs, ['host list --json'])
  assert.deepEqual(await worker.request('machines.stop'), { ok: true })
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('the footer names the computer without its owner and the open machine in full', () => {
  assert.equal(M.short('Sam’s MacBook Pro'), 'MacBook Pro')
  assert.equal(M.short("Sam's Mac mini"), 'Mac mini')
  assert.equal(M.short('build-box'), 'build-box')
  const remote = { machines: [box({ name: 'Box' })] }
  assert.equal(M.title('ssh:box', remote), 'Box')
  assert.equal(M.title(null, remote), 'Machines')
  assert.equal(M.title('ssh:gone', null), 'Machines')
  assert.ok(!M.view(ctx({ name: '<img>' })).includes('<img>'))
})

test('the computer name comes from macOS and falls back to the host name', async () => {
  main.seams.run = async () => 'Studio Mac\n'
  assert.equal(await main.computerName('darwin', 'x.local'), 'Studio Mac')
  main.seams.run = async () => null
  assert.equal(await main.computerName('darwin', 'x.local'), 'x')
  assert.equal(await main.computerName('linux', 'build-box'), 'build-box')
})
