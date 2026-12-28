export type RepeatMode = 'off' | 'context' | 'track'

export type ShuffleMode = 'off' | 'on' | 'smart' | 'unsure'

export type Device = { id: string; name: string; type: string; active: boolean; volume: number | null }

export type AlbumRef = { uri: string | null; id: string | null; name: string; year: number | null; total: number | null; number: number | null; openUrl: string | null }

export type NowPlaying = {
  trackId: string | null
  uri: string | null
  name: string
  artists: string
  album: string
  cover: string | null
  durationMs: number
  progressMs: number
  isPlaying: boolean
  shuffle: ShuffleMode
  repeat: RepeatMode
  liked: boolean | null
  device: Device | null
  contextUri: string | null
  albumRef: AlbumRef | null
}

export type Row = {
  kind: 'track' | 'artist' | 'album' | 'playlist' | 'liked' | 'dj' | 'daylist'
  id: string
  uri: string
  name: string
  sub: string
  cover: string | null
  year?: number | null
  count?: number | null
  number?: number | null
  durationMs?: number | null
  liked?: boolean | null
  addedAt?: number | null
}

export type Setup = 'connected' | 'clientId' | 'signIn'

export type App = 'spotify' | 'music'

export type PlayerView =
  | { status: 'signedOut'; message: string | null; needsClientId: boolean; mac: boolean }
  | { status: 'choose'; mac: boolean }
  | { status: 'ok'; app: App; now: NowPlaying | null; devices: Device[]; checkedAt: number; setup: Setup; pausedMs: number }
  | { status: 'error'; message: string }

export type ListView = { rows: Row[]; message: string | null; savedAt?: number | null }

export type LibraryView = { made: Row[]; playlists: Row[]; artists: Row[]; albums: Row[]; needsReauth: boolean; message: string | null; savedAt?: number | null }

export type SearchView = { songs: Row[]; artists: Row[]; albums: Row[]; playlists: Row[]; message: string | null; savedAt?: number | null }

export type QueueView = { now: Row | null; next: Row[]; message: string | null }

export type Command =
  | { action: 'play' }
  | { action: 'pause' }
  | { action: 'next' }
  | { action: 'previous' }
  | { action: 'seek'; positionMs: number }
  | { action: 'shuffle'; on: boolean }
  | { action: 'repeat'; mode: RepeatMode }
  | { action: 'volume'; percent: number }
  | { action: 'transfer'; deviceId: string }
  | { action: 'like'; trackId: string; on: boolean }
  | { action: 'playContext'; contextUri: string; offsetUri?: string; shuffle?: boolean }
  | { action: 'playTrack'; uri: string }
  | { action: 'queue'; uri: string }
  | { action: 'dj' }
  | { action: 'openApp' }

export type CommandResult = { ok: true } | { ok: false; message: string }

export type AuthStart = { url: string } | { error: string }
