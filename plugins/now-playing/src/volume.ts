export type VolumeState = {
  resolve(reported: number, now?: number): number
  commit(next: number, now?: number): number
  toggleMute(current: number, now?: number): number
  setDragging(active: boolean): void
  isDragging(): boolean
}

export function clampVolume(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(100, Math.max(0, Math.round(value)))
}

export function createVolumeState(overrideMs = 1800, fallbackVolume = 50): VolumeState {
  let dragging = false
  let lastNonZero = clampVolume(fallbackVolume) || 50
  let override: { value: number; until: number } | null = null

  const commit = (next: number, now = Date.now()): number => {
    const clamped = clampVolume(next)
    if (clamped > 0) lastNonZero = clamped
    override = { value: clamped, until: now + overrideMs }
    return clamped
  }

  return {
    resolve(reported: number, now = Date.now()): number {
      const current = override && now < override.until ? override.value : clampVolume(reported)
      if (current > 0) lastNonZero = current
      return current
    },
    commit,
    toggleMute(current: number, now = Date.now()): number {
      const clamped = clampVolume(current)
      if (clamped > 0) {
        lastNonZero = clamped
        return commit(0, now)
      }
      return commit(lastNonZero, now)
    },
    setDragging(active: boolean): void {
      dragging = active
    },
    isDragging(): boolean {
      return dragging
    }
  }
}
