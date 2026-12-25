import { describe, expect, it } from 'vitest'
import { imageTokens, readImageInfo } from './format.js'
import { jpeg, png, webp } from './images.test-support.js'

describe('readImageInfo', () => {
  it.each([
    ['PNG', png(1440, 900), 'image/png'],
    ['baseline JPEG after an EXIF segment', jpeg(1440, 900), 'image/jpeg'],
    ['progressive JPEG', jpeg(1440, 900, 0xc2), 'image/jpeg'],
    ['lossy WebP', webp('VP8 ', 1440, 900), 'image/webp'],
    ['lossless WebP', webp('VP8L', 1440, 900), 'image/webp'],
    ['extended WebP', webp('VP8X', 1440, 900), 'image/webp'],
  ])('reads a %s', (_name, bytes, mediaType) => {
    expect(readImageInfo(bytes)).toEqual({ mediaType, width: 1440, height: 900 })
  })

  it.each([
    ['HTML', Buffer.from('<!doctype html><title>x</title>')],
    ['an empty file', Buffer.alloc(0)],
    ['a cut PNG', png(10, 10).subarray(0, 20)],
    ['a JPEG without a frame', jpeg(10, 10).subarray(0, 14)],
    ['a cut WebP', webp('VP8X', 10, 10).subarray(0, 25)],
    ['a PNG of zero width', png(0, 10)],
  ])('rejects %s', (_name, bytes) => {
    expect(readImageInfo(bytes)).toBeUndefined()
  })
})

it('estimates tokens by area, up to what servers scale an image down to', () => {
  expect(imageTokens({ width: 640, height: 300 })).toBe(256)
  expect(imageTokens({ width: 1440, height: 6800 })).toBe(4100)
})
