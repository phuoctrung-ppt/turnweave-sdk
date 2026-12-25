import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ImageError, ImageStore } from './store.js'
import { png } from './images.test-support.js'

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'image-store-'))
  return { root, dir: join(root, 'images'), store: new ImageStore(join(root, 'images')) }
}

describe('ImageStore', () => {
  it('keeps one private copy per content and survives the original being deleted', () => {
    const { root, dir, store } = setup()
    const path = join(root, 'a.png')
    writeFileSync(path, png(1440, 900))
    const ref = store.addFile(path, 'shots/a.png')
    expect(ref).toEqual({ sha256: expect.stringMatching(/^[a-f0-9]{64}$/), mediaType: 'image/png', width: 1440, height: 900, bytes: 33, name: 'shots/a.png' })
    expect(store.put(png(1440, 900), 'b.png').sha256).toBe(ref.sha256)
    expect(readdirSync(dir)).toEqual([ref.sha256])
    expect(statSync(join(dir, ref.sha256)).mode & 0o777).toBe(0o600)
    rmSync(path)
    expect(store.read(ref)).toEqual(png(1440, 900))
  })

  it('does not return a missing or changed copy, or follow a forged name', () => {
    const { dir, store } = setup()
    const ref = store.put(png(10, 10), 'a.png')
    writeFileSync(join(dir, ref.sha256), png(11, 11))
    expect(store.read(ref)).toBeUndefined()
    expect(store.read({ ...ref, sha256: 'f'.repeat(64) })).toBeUndefined()
    expect(store.read({ ...ref, sha256: '../../etc/passwd' })).toBeUndefined()
  })

  it.each([
    ['too many pixels', png(5001, 5000), /20 million pixels.*in parts/],
    ['a side that is too long', png(8001, 10), /8000.*in parts/],
    ['too many bytes', png(10, 10, 5 * 1024 * 1024), /5 MB/],
    ['another format', Buffer.from('<html>'), /PNG, JPEG or WebP/],
  ])('rejects %s', (_name, bytes, message) => {
    const { root, store } = setup()
    const path = join(root, 'a.png')
    writeFileSync(path, bytes)
    expect(() => store.put(bytes, 'a.png')).toThrow(ImageError)
    expect(() => store.addFile(path, 'a.png')).toThrow(message)
  })

  it('names the file it cannot open', () => {
    const { root, store } = setup()
    mkdirSync(join(root, 'dir.png'))
    expect(() => store.addFile(join(root, 'none.png'), 'none.png')).toThrow(/none\.png/)
    expect(() => store.addFile(join(root, 'dir.png'), 'dir.png')).toThrow(ImageError)
  })
})
