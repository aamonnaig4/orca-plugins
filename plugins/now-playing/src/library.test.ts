import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { FetchFn } from './client'
import type { CommandResult, ListView, NowPlaying, PlayerView } from './protocol'
import { REFRESH_KEY, startWorker, type WorkerDeps } from './worker'

const S = '\u001f'
const TRACK = '0Ov9Hh2ygoGCkwTXMRYRcp'
const uris = (...ids: string[]): string => ids.map((id) => `spotify%3Atrack%3A${id}`).join(',')
const SAVED = `/me/library?uris=${uris(TRACK)}`
const CHECK = `/me/library/contains?uris=${uris(TRACK)}`

type Reply = { status: number; body?: unknown; retryAfter?: string }

const song = (id: string, artist = 'ar1') => ({ type: 'track', id, uri: `spotify:track:${id}`, name: `Song ${id}`, duration_ms: 1000, artists: [{ id: artist, name: 'The Harbor Lights' }], album: { name: 'B', uri: 'spotify:album:al1', images: [] } })

async function harness(extra: Record<string, Reply> = {}, platform = 'linux') {
  const replies: Record<string, Reply> = {
    '/me/player?additional_types=episode': { status: 200, body: { is_playing: true, item: song(TRACK), device: { id: 'd1', name: 'Speaker', type: 'Speaker', is_active: true } } },
    '/me/player/devices': { status: 200, body: { devices: [] } },
    [CHECK]: { status: 200, body: [false] },
    ...extra
  }
  const calls: string[] = []
  let clock = 1_000_000
  let gate: { path: string; held: () => void; open: Promise<void> } | null = null
  const fetch: FetchFn = async (url, init) => {
    const path = url.replace('https://api.spotify.com/v1', '')
    const method = init?.method ?? 'GET'
    const token = url.includes('/api/token')
    if (!token) calls.push(`${method} ${path}`)
    const reply: Reply = token ? { status: 200, body: { access_token: 'a', expires_in: 36_000 } } : (replies[path] ?? { status: method === 'GET' ? 404 : 200 })
    if (gate?.path === path) {
      const { open, held } = gate
      gate = null
      held()
      await open
    }
    return {
      ok: reply.status < 300,
      status: reply.status,
      headers: { get: (name: string) => (name === 'retry-after' ? (reply.retryAfter ?? null) : null) },
      json: async () => reply.body ?? null,
      arrayBuffer: async () => new ArrayBuffer(0)
    }
  }
  const run: WorkerDeps['run'] = async () => ['playing', `spotify:track:${TRACK}`, 'Song', 'A', 'B', '', '1000', '0', 'false', 'false', '50'].join(S)
  const host = mockHost({ storage: { app: 'spotify', syncedAt: clock }, settings: { clientId: 'cid' }, secrets: { [REFRESH_KEY]: 'r1' } })
  const listen = (() => assert.fail('no sign-in here')) as unknown as WorkerDeps['listen']
  const worker = await mountWorker({ default: (orca) => void startWorker(orca, { fetch, now: () => clock, listen, run, platform }) }, { host })
  return {
    replies,
    calls,
    advance: (ms: number) => void (clock += ms),
    hold: (path: string) => {
      let release = (): void => undefined
      let held = (): void => undefined
      const asked = new Promise<void>((resolve) => (held = resolve))
      gate = { path, held, open: new Promise((resolve) => (release = resolve)) }
      return { asked, release }
    },
    count: (call: string) => calls.filter((other) => other === call).length,
    now: async (): Promise<NowPlaying> => {
      const answer = (await worker.request('player.get')) as PlayerView
      return answer.status === 'ok' && answer.now ? answer.now : assert.fail('nothing playing')
    },
    like: async (on: boolean) => (await worker.request('command', { action: 'like', trackId: TRACK, on })) as CommandResult,
    tracks: async (input: Record<string, string>) => (await worker.request('tracks.get', input)) as ListView
  }
}

test('the heart reads, saves and removes through the library endpoints', async () => {
  const h = await harness()
  assert.equal((await h.now()).liked, false)
  assert.equal(h.count(`GET ${CHECK}`), 1)
  assert.deepEqual(await h.like(true), { ok: true })
  assert.equal(h.count(`PUT ${SAVED}`), 1)
  assert.equal((await h.now()).liked, true)
  assert.deepEqual(await h.like(false), { ok: true })
  assert.equal(h.count(`DELETE ${SAVED}`), 1)
  assert.equal((await h.now()).liked, false)
  assert.equal(h.calls.some((call) => call.includes('/me/tracks')), false)
})

test('a failed check says why, waits before asking again, then recovers', async () => {
  const h = await harness({ [CHECK]: { status: 403 } })
  const first = await h.now()
  assert.equal(first.liked, null)
  assert.equal(first.likedNote, "Can't check Liked Songs: Spotify did not allow that.")
  h.advance(2000)
  assert.equal((await h.now()).likedNote, first.likedNote)
  assert.equal(h.count(`GET ${CHECK}`), 1)
  h.replies[CHECK] = { status: 200, body: [true] }
  h.advance(30_000)
  const later = await h.now()
  assert.equal(later.liked, true)
  assert.equal(later.likedNote, undefined)
})

test('an answer with the wrong number of flags is a failed check, not "not liked"', async () => {
  const h = await harness({ [CHECK]: { status: 200, body: [] } })
  const now = await h.now()
  assert.equal(now.liked, null)
  assert.ok(now.likedNote)
})

test('while the API is paused the Mac player says so, and keeps a heart it already knows', async () => {
  const unknown = await harness({ [CHECK]: { status: 429, retryAfter: '40' } }, 'darwin')
  assert.equal((await unknown.now()).likedNote, "Can't check Liked Songs: Spotify's API is paused for 40s.")
  unknown.advance(10_000)
  assert.equal((await unknown.now()).likedNote, "Can't check Liked Songs: Spotify's API is paused for 30s.")
  assert.equal(unknown.count(`GET ${CHECK}`), 1)
  const known = await harness({ [CHECK]: { status: 200, body: [true] }, '/albums/al1/tracks?limit=50': { status: 429, retryAfter: '300' } }, 'darwin')
  assert.equal((await known.now()).liked, true)
  await known.tracks({ kind: 'album', id: 'al1' })
  assert.equal((await known.now()).liked, true)
})

test('a refused save reports the reason and keeps the old state', async () => {
  const h = await harness({ [SAVED]: { status: 403 } })
  assert.equal((await h.now()).liked, false)
  assert.deepEqual(await h.like(true), { ok: false, message: 'Spotify did not allow that.' })
  assert.equal((await h.now()).liked, false)
})

test('a slow check does not undo a like made meanwhile', async () => {
  const h = await harness()
  const { asked, release } = h.hold(CHECK)
  const slow = h.now()
  await Promise.race([asked, slow])
  assert.deepEqual(await h.like(true), { ok: true })
  release()
  assert.equal((await slow).liked, true)
  assert.equal((await h.now()).liked, true)
})

const ids = Array.from({ length: 45 }, (_, i) => (i === 44 ? TRACK : `t${i}`))
const first = `/me/library/contains?uris=${uris(...ids.slice(0, 40))}`
const rest = `/me/library/contains?uris=${uris(...ids.slice(40))}`
const album = { '/albums/al1/tracks?limit=50': { status: 200, body: { items: ids.map((id) => song(id)) } } }

test('a long album checks its hearts 40 songs at a time, and the player reuses them', async () => {
  const h = await harness({ ...album, [first]: { status: 200, body: ids.slice(0, 40).map((_, i) => i === 0) }, [rest]: { status: 200, body: [false, false, false, false, true] } })
  const list = await h.tracks({ kind: 'album', id: 'al1' })
  assert.deepEqual(list.rows.map((row) => row.liked), ids.map((id) => id === 't0' || id === TRACK))
  assert.equal(list.likedNote, undefined)
  assert.equal((await h.now()).liked, true)
  assert.equal(h.calls.filter((call) => call.includes('contains')).length, 2)
})

test('an album still opens when its hearts cannot be checked, and says why', async () => {
  const h = await harness({ ...album, [first]: { status: 200, body: ids.slice(0, 40).map(() => true) }, [rest]: { status: 500 } })
  const list = await h.tracks({ kind: 'album', id: 'al1' })
  assert.equal(list.message, null)
  assert.deepEqual(list.rows.map((row) => row.liked), ids.map((_, i) => (i < 40 ? true : null)))
  assert.equal(list.likedNote, "Can't check Liked Songs: Spotify answered 500.")
})

test('playlist songs come from the items endpoint', async () => {
  const h = await harness({ '/playlists/p1/items?limit=100': { status: 200, body: { items: [{ item: song('t1') }] } } })
  assert.deepEqual((await h.tracks({ kind: 'playlist', id: 'p1' })).rows.map((row) => row.id), ['t1'])
})

const TOP = '/artists/ar1/top-tracks?market=from_token'
const SEARCH = `/search?q=${encodeURIComponent('artist:"The  Harbor  Lights"')}&type=track&limit=10`
const artist = { kind: 'artist', id: 'ar1', name: 'The "Harbor" Lights' }

test('an artist keeps top songs where the app has them, else asks once and falls back to search', async () => {
  const allowed = await harness({ [TOP]: { status: 200, body: { tracks: [song('t9')] } } })
  assert.deepEqual((await allowed.tracks(artist)).rows.map((row) => row.id), ['t9'])
  assert.equal(allowed.calls.some((call) => call.includes('/search')), false)
  for (const status of [403, 404, 410]) {
    const h = await harness({ [TOP]: { status }, [SEARCH]: { status: 200, body: { tracks: { items: [song('t1'), song('t2', 'other'), null] } } } })
    assert.deepEqual((await h.tracks(artist)).rows.map((row) => row.id), ['t1'])
    assert.deepEqual((await h.tracks(artist)).rows.map((row) => row.id), ['t1'])
    assert.equal(h.count(`GET ${TOP}`), 1)
    h.replies[SEARCH] = { status: 200, body: { tracks: { items: [song('t2', 'other')] } } }
    assert.equal((await h.tracks(artist)).message, 'Spotify found no songs for this artist. The play button still plays them.')
  }
  const down = await harness({ [TOP]: { status: 500 } })
  assert.equal((await down.tracks(artist)).rows.length, 0)
  down.replies[TOP] = { status: 200, body: { tracks: [song('t9')] } }
  assert.deepEqual((await down.tracks(artist)).rows.map((row) => row.id), ['t9'])
  assert.equal(down.calls.some((call) => call.includes('/search')), false)
})
