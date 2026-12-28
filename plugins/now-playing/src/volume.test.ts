import { assert, test } from 'orca/testing'
import { clampVolume, createVolumeState } from './volume'

test('clampVolume bounds values to integer percentages between 0 and 100', () => {
  assert.equal(clampVolume(-15), 0)
  assert.equal(clampVolume(140), 100)
  assert.equal(clampVolume(42.6), 43)
  assert.equal(clampVolume(Number.NaN), 0)
})

test('resolve keeps the optimistic value until the override window expires', () => {
  const volume = createVolumeState(1800)
  assert.equal(volume.resolve(65, 1000), 65)
  assert.equal(volume.commit(30, 1000), 30)
  assert.equal(volume.resolve(65, 2000), 30)
  assert.equal(volume.resolve(65, 2800), 65)
})

test('toggleMute mutes to zero and restores the previous non-zero volume', () => {
  const volume = createVolumeState(1800)
  volume.resolve(72, 1000)
  assert.equal(volume.toggleMute(72, 1000), 0)
  assert.equal(volume.resolve(72, 1500), 0)
  assert.equal(volume.toggleMute(0, 1600), 72)
  assert.equal(volume.resolve(0, 2000), 72)
})

test('toggleMute falls back when starting muted with no prior non-zero volume', () => {
  const volume = createVolumeState(1800, 50)
  assert.equal(volume.resolve(0, 1000), 0)
  assert.equal(volume.toggleMute(0, 1000), 50)
})

test('dragging state tracks active pointer interaction', () => {
  const volume = createVolumeState()
  assert.equal(volume.isDragging(), false)
  volume.setDragging(true)
  assert.equal(volume.isDragging(), true)
  volume.setDragging(false)
  assert.equal(volume.isDragging(), false)
})
