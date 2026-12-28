import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseFrames, sampleOf } from '../src/remote.ts'
import { remoteScript } from '../src/remote-script.ts'

const NONCE = 'abcd1234'
const MAC = readFileSync(new URL('./fixtures/remote-mac.txt', import.meta.url), 'utf8').split('\n')
const posix = process.platform !== 'win32'

test('a real Mac terminal reading gives CPU, memory, network, disk and top processes', () => {
  const frames = parseFrames(MAC, NONCE)
  assert.deepEqual(frames.slice(0, 2).map((f) => f.seq), [1, 2])
  const s = sampleOf(frames.slice(0, 2))
  assert.equal(s.cpu, 84)
  assert.equal(s.cores, 15)
  assert.equal(s.memory.total, 25769803776)
  assert.equal(s.memory.used, (648129 - 13366 + 198311 + 112771) * 16384)
  assert.equal(s.net.down, (11763586144 - 11763491344) / 3)
  assert.equal(s.net.up, (12636895217 - 12636754457) / 3)
  assert.equal(s.disk.read, (1401221931008 - 1401122590720) / 3)
  assert.equal(s.disk.free, 125404368 * 1024)
  assert.deepEqual(s.byCpu[1], { pid: 75694, name: 'spotlightknowledged.updater', value: 140.9 })
  assert.ok(s.byMem.some((p) => p.name === 'Orca Helper (Renderer)' && p.pid === 30208))
})

test('the echoed command is never read as a frame', () => {
  assert.deepEqual(parseFrames(['$ ' + remoteScript(NONCE), ...remoteScript(NONCE).split('; ')], NONCE), [])
})

test('an unfinished frame, another run and frames already seen are skipped', () => {
  const end = MAC.findIndex((l) => l.startsWith('~E'))
  assert.equal(parseFrames(MAC.slice(0, end), NONCE).length, 0)
  assert.equal(parseFrames(MAC, 'zzzz9999').length, 0)
  assert.equal(parseFrames(MAC, NONCE, 1)[0].seq, 2)
})

test('rows a narrow terminal wrapped are joined again', () => {
  const wrapped = MAC.flatMap((l) => l.match(/.{1,40}/g) ?? [''])
  assert.deepEqual(parseFrames(wrapped, NONCE), parseFrames(MAC, NONCE))
})

test('garbage and hostile rows give no numbers instead of wrong ones', () => {
  const frames = parseFrames(['~B,abcd1234,1,Darwin,100', '~i,lots', '~c,x,y,z', '~v,nope', '~n,bad', '~d,bad', '~t,-4,1,1,evil', '~t,12,NaN,1,evil', '~t,12,5,1,<img,src=x>', '~E,abcd1234,1'], NONCE)
  const s = sampleOf(frames)
  assert.equal(s.cpu, null)
  assert.equal(s.memory, null)
  assert.equal(s.net, null)
  assert.equal(s.disk, null)
  assert.deepEqual(s.byCpu, [{ pid: 12, name: '<img src=x>', value: 5 }])
  assert.equal(sampleOf([]), null)
})

test('a counter that went backwards gives no rate', () => {
  const frames = parseFrames(MAC, NONCE).slice(0, 2)
  frames[0].net.rx = frames[1].net.rx + 1
  assert.equal(sampleOf(frames).net.down, null)
})

test('the script stays inside the limits of a typed terminal command', () => {
  const script = remoteScript(NONCE)
  assert.ok(script.length < 4096)
  assert.ok(!script.includes('\\') && !script.includes('\n') && !script.includes('!'))
  assert.equal(script.split("'").length, 3)
  assert.throws(() => remoteScript("x'; rm"))
})

test('the script parses in sh and its first frame reads back on this computer', { skip: !posix }, async () => {
  const script = remoteScript(NONCE)
  assert.equal(spawnSync('sh', ['-n', '-c', script]).status, 0)
  const child = spawn('sh', ['-c', script], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
  let out = ''
  try {
    for await (const chunk of child.stdout) {
      out += chunk
      if (/^~E,/m.test(out)) break
    }
  } finally {
    process.kill(-child.pid, 'SIGKILL')
  }
  const s = sampleOf(parseFrames(out.split('\n'), NONCE))
  assert.ok(s.memory.total > 0 && s.memory.used > 0 && s.memory.used <= s.memory.total)
  assert.ok(s.disk.total > 0)
  assert.ok(s.cores > 0)
})

const PROC = {
  stat: ['cpu  1000 0 500 8000 500 0 0 0 0 0\ncpu0 1 1 1 1\n', 'cpu  1300 0 600 8500 600 0 0 0 0 0\ncpu0 1 1 1 1\n'],
  meminfo: 'MemTotal:       16000000 kB\nMemFree:         1000000 kB\nMemAvailable:   12000000 kB\nBuffers:          100000 kB\nCached:          9000000 kB\nSwapTotal:             0 kB\nSwapFree:              0 kB\n',
  'net/route': 'Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\neth0\t00000000\t0100000A\t0003\t0\t0\t100\t00000000\t0\t0\t0\neth0\t0000000A\t00000000\t0001\t0\t0\t100\t00FFFFFF\t0\t0\t0\n',
  'net/dev': 'Inter-|   Receive |  Transmit\n face |bytes packets errs drop fifo frame compressed multicast|bytes packets errs drop fifo colls carrier compressed\n    lo: 999 1 0 0 0 0 0 0 999 1 0 0 0 0 0 0\n  eth0: 5000000 10 0 0 0 0 0 0 2000000 10 0 0 0 0 0 0\n  eth1: 777 10 0 0 0 0 0 0 777 10 0 0 0 0 0 0\nveth12: 888 1 0 0 0 0 0 0 888 1 0 0 0 0 0 0\n',
  diskstats: ' 259       0 nvme0n1 100 0 2000 0 50 0 1000 0 0 0 0\n 259       1 nvme0n1p1 100 0 2000 0 50 0 1000 0 0 0 0\n   7       0 loop0 1 0 1 0 0 0 0 0 0 0 0\n'
}
const TOP = `top - 10:00:00 up 1 day
Tasks: 2 total

    PID USER      PR  NI    VIRT    RES    SHR S  %CPU  %MEM     TIME+ COMMAND
      1 root      20   0  100000   1000   1000 S   0.0   0.1   0:01.00 systemd

top - 10:00:01 up 1 day

    PID USER      PR  NI    VIRT    RES    SHR S  %CPU  %MEM     TIME+ COMMAND
   4242 dev       20   0 1200000   1.2g   1000 R 187.5   7.5   9:01.00 node
      9 dev       20   0  100000   1000   1000 S   2.0   0.1   0:01.00 tmux: server
`

test('raw Linux files go through the real shell pipeline to the right numbers', { skip: !posix }, () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'am-linux-'))
  try {
    mkdirSync(path.join(dir, 'proc/net'), { recursive: true })
    mkdirSync(path.join(dir, 'bin'))
    for (const [name, text] of Object.entries(PROC)) if (name !== 'stat') writeFileSync(path.join(dir, 'proc', name), text)
    writeFileSync(path.join(dir, 'top.txt'), TOP)
    const stub = (name, body) => {
      writeFileSync(path.join(dir, 'bin', name), '#!/bin/sh\n' + body + '\n')
      chmodSync(path.join(dir, 'bin', name), 0o755)
    }
    stub('uname', 'echo Linux')
    stub('getconf', 'echo 8')
    stub('df', 'printf "Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/nvme0n1p1 1000000 400000 600000 40%% /\\n"')
    stub('top', `cat ${dir}/top.txt`)
    stub('ps', 'printf "   4242 187 1258291 node\\n      9 2.0 1000 tmux: server\\n"')
    const run = (seq) => {
      writeFileSync(path.join(dir, 'proc/stat'), PROC.stat[seq - 1])
      const script = remoteScript(NONCE).replaceAll('/proc/', dir + '/proc/').replace('-lt 600', '-lt 1').replace('sleep 2', 'true')
      const out = spawnSync('sh', ['-c', script], { encoding: 'utf8', env: { ...process.env, PATH: path.join(dir, 'bin') + ':' + process.env.PATH } }).stdout
      return out.replace('~B,abcd1234,1,', `~B,abcd1234,${seq},`).replace('~E,abcd1234,1', `~E,abcd1234,${seq}`).replace(/(,Linux),\d+/, `$1,${100 + seq * 2}`)
    }
    const frames = parseFrames((run(1) + run(2)).split('\n'), NONCE)
    assert.equal(frames.length, 2)
    assert.equal(sampleOf(frames.slice(0, 1)).cpu, null)
    const s = sampleOf(frames)
    assert.equal(s.cpu, 40)
    assert.equal(s.cores, 8)
    assert.deepEqual(s.memory, { used: 4000000 * 1024, total: 16000000 * 1024 })
    assert.deepEqual(frames[1].net, { rx: 5000000, tx: 2000000 })
    assert.deepEqual(frames[1].io, { read: 2000 * 512, write: 1000 * 512, devices: 1 })
    assert.equal(s.disk.free, 600000 * 1024)
    assert.deepEqual(s.byCpu, [{ pid: 4242, name: 'node', value: 187.5 }, { pid: 9, name: 'tmux: server', value: 2 }])
    assert.deepEqual(s.byMem[0], { pid: 4242, name: 'node', value: 1258291 * 1024 })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
