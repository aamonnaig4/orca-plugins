import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { FetchFn } from './client'
import type { CommandResult, PlayerView, ShuffleMode } from './protocol'
import { REFRESH_KEY, startWorker, type WorkerDeps } from './worker'

const wait = globalThis.setTimeout
globalThis.setTimeout = ((run: () => void, ms: number) => wait(run, ms > 5000 ? ms : 0)) as typeof globalThis.setTimeout

const S = '\u001f'
const TRACK = '0Ov9Hh2ygoGCkwTXMRYRcp'
const PLAYER = '/me/player?additional_types=episode'

type World = { shuffling: boolean; smart: boolean; stuck: boolean; device: string; playerStatus: number }
type Options = { world?: Partial<World>; signedIn?: boolean; platform?: string; app?: string }

async function harness(options: Options = {}) {
  const world: World = { shuffling: true, smart: false, stuck: false, device: 'Computer', playerStatus: 200, ...options.world }
  const calls: string[] = []
  const scripts: string[] = []
  let clock = 1_000_000
  let gate: { held: () => void; open: Promise<void> } | null = null
  const setShuffling = (on: boolean): void => {
    world.shuffling = on
    if (!on && !world.stuck) world.smart = false
  }
  const device = () => ({ id: 'd1', name: 'Mac', type: world.device, is_active: true, volume_percent: 50 })
  const answer = (path: string): unknown => {
    if (path === PLAYER) return { is_playing: true, shuffle_state: world.shuffling, smart_shuffle: world.shuffling && world.smart, item: { type: 'track', id: TRACK, uri: `spotify:track:${TRACK}`, name: 'Song', duration_ms: 1000 }, device: device() }
    if (path === '/me/player/devices') return { devices: [device()] }
    if (path.startsWith('/me/player/shuffle')) setShuffling(path.includes('state=true'))
    return null
  }
  const fetch: FetchFn = async (url, init) => {
    const token = url.includes('/api/token')
    const path = url.replace('https://api.spotify.com/v1', '')
    if (!token) calls.push(`${init?.method ?? 'GET'} ${path}`)
    const body = token ? { access_token: 'a', expires_in: 36_000 } : answer(path)
    const status = path === PLAYER ? world.playerStatus : 200
    if (gate && path === PLAYER) {
      const { open, held } = gate
      gate = null
      held()
      await open
    }
    return { ok: status < 300, status, headers: { get: () => null }, json: async () => body, arrayBuffer: async () => new ArrayBuffer(0) }
  }
  const run: WorkerDeps['run'] = async (_file, args) => {
    const set = /set shuffl(?:ing|e enabled) to (true|false)/.exec(args.join(' '))
    if (!set && options.app === 'music') return ['playing', '0123456789ABCDEF', 'Song', 'A', 'B', '100', '0', String(world.shuffling), 'off', '50', 'false'].join(S)
    if (!set) return ['playing', `spotify:track:${TRACK}`, 'Song', 'A', 'B', '', '1000', '0', String(world.shuffling), 'false', '50'].join(S)
    scripts.push(set[0])
    setShuffling(set[1] === 'true')
    return ''
  }
  const host = mockHost({ storage: { app: options.app ?? 'spotify', syncedAt: clock }, settings: { clientId: 'cid' }, secrets: options.signedIn === false ? {} : { [REFRESH_KEY]: 'r1' } })
  const listen = (() => assert.fail('no sign-in here')) as unknown as WorkerDeps['listen']
  const worker = await mountWorker({ default: (orca) => void startWorker(orca, { fetch, now: () => clock, listen, run, platform: options.platform ?? 'darwin' }) }, { host })
  return {
    world,
    calls,
    scripts,
    advance: (ms: number) => void (clock += ms),
    holdPlayer: () => {
      let release = (): void => undefined
      let held = (): void => undefined
      const asked = new Promise<void>((resolve) => (held = resolve))
      gate = { held, open: new Promise((resolve) => (release = resolve)) }
      return { asked, release }
    },
    asks: () => calls.filter((call) => call === `GET ${PLAYER}`).length,
    shuffle: async (): Promise<ShuffleMode> => {
      const answer = (await worker.request('player.get')) as PlayerView
      return answer.status === 'ok' && answer.now ? answer.now.shuffle : assert.fail('nothing playing')
    },
    set: async (on: boolean) => (await worker.request('command', { action: 'shuffle', on })) as CommandResult
  }
}

test('the Mac app says shuffle is on, and Spotify says which kind', async () => {
  assert.equal(await (await harness({ world: { smart: true } })).shuffle(), 'smart')
  assert.equal(await (await harness()).shuffle(), 'on')
  const off = await harness({ world: { shuffling: false } })
  assert.equal(await off.shuffle(), 'off')
  assert.equal(off.asks(), 0)
})

test('shuffle stays unsure when Spotify cannot confirm the kind', async () => {
  const signedOut = await harness({ signedIn: false })
  assert.equal(await signedOut.shuffle(), 'unsure')
  assert.equal(signedOut.calls.length, 0)
  const failing = await harness({ world: { playerStatus: 500 } })
  assert.equal(await failing.shuffle(), 'unsure')
  failing.advance(2000)
  assert.equal(await failing.shuffle(), 'unsure')
  assert.equal(failing.asks(), 1)
  assert.equal(await (await harness({ world: { device: 'Smartphone' } })).shuffle(), 'unsure')
})

test('the kind is asked again after 30 seconds, and at once after shuffle went off and on', async () => {
  const h = await harness()
  assert.equal(await h.shuffle(), 'on')
  h.world.smart = true
  h.advance(28_000)
  assert.equal(await h.shuffle(), 'on')
  assert.equal(h.asks(), 1)
  h.advance(2000)
  assert.equal(await h.shuffle(), 'smart')
  h.world.shuffling = false
  assert.equal(await h.shuffle(), 'off')
  h.world.shuffling = true
  h.world.smart = false
  assert.equal(await h.shuffle(), 'on')
  assert.equal(h.asks(), 3)
})

test('Smart Shuffle goes off first on the way to plain shuffle, and the old answer is not reused', async () => {
  const h = await harness({ world: { smart: true } })
  assert.equal(await h.shuffle(), 'smart')
  assert.deepEqual(await h.set(true), { ok: true })
  assert.deepEqual(h.scripts, ['set shuffling to false', 'set shuffling to true'])
  assert.equal(await h.shuffle(), 'on')
  assert.equal(h.asks(), 2)
})

for (const [where, options] of [['this Mac', {}], ['another device', { platform: 'linux' }]] as const) {
  test(`an answer Spotify gave before the switch does not come back after it (${where})`, async () => {
    const h = await harness({ ...options, world: { smart: true } })
    assert.equal(await h.shuffle(), 'smart')
    h.advance(30_000)
    const { asked, release } = h.holdPlayer()
    const slow = h.shuffle()
    await Promise.race([asked, slow])
    assert.deepEqual(await h.set(true), { ok: true })
    release()
    await slow
    assert.equal(await h.shuffle(), 'on')
  })
}

test('off to plain, and Smart Shuffle to off, take one step', async () => {
  const h = await harness({ world: { shuffling: false } })
  assert.equal(await h.shuffle(), 'off')
  assert.deepEqual(await h.set(true), { ok: true })
  assert.equal(await h.shuffle(), 'on')
  h.world.smart = true
  assert.deepEqual(await h.set(false), { ok: true })
  assert.deepEqual(h.scripts, ['set shuffling to true', 'set shuffling to false'])
  assert.equal(await h.shuffle(), 'off')
})

test('when Spotify comes back with Smart Shuffle, the panel says so', async () => {
  const h = await harness({ world: { smart: true, stuck: true } })
  await h.shuffle()
  assert.deepEqual(await h.set(true), { ok: false, message: 'Smart Shuffle is still on. Change it in the Spotify app.' })
  assert.equal(await h.shuffle(), 'smart')
})

test('Windows and Linux read the kind from the player answer they already ask for', async () => {
  const h = await harness({ platform: 'linux', world: { smart: true, device: 'Smartphone' } })
  assert.equal(await h.shuffle(), 'smart')
  assert.equal(h.asks(), 1)
  assert.deepEqual(await h.set(true), { ok: true })
  assert.deepEqual(h.calls.filter((call) => call.startsWith('PUT')), ['PUT /me/player/shuffle?state=false', 'PUT /me/player/shuffle?state=true'])
  assert.equal(await h.shuffle(), 'on')
  assert.equal(h.asks(), 2)
  assert.equal(h.scripts.length, 0)
})

test('Apple Music switches in one step and never asks Spotify', async () => {
  const h = await harness({ app: 'music' })
  assert.equal(await h.shuffle(), 'on')
  assert.deepEqual(await h.set(false), { ok: true })
  assert.equal(await h.shuffle(), 'off')
  assert.deepEqual(await h.set(true), { ok: true })
  assert.equal(await h.shuffle(), 'on')
  assert.equal(h.scripts.length, 2)
  assert.equal(h.calls.length, 0)
})
