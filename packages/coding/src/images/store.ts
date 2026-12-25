import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ImageRef } from '../contracts/model.js'
import { IMAGE_MESSAGES as MSG } from '../messages/images.js'
import { IMAGE_LIMITS, readImageInfo } from './format.js'

/** An image that cannot be used; the message says why and what to do. */
export class ImageError extends Error {
  constructor(message: string) { super(message); this.name = 'ImageError' }
}

/**
 * Image bytes by content hash. Conversations keep only an ImageRef, so journals stay
 * small and a resumed session still has the image after the original file is gone.
 */
export class ImageStore {
  constructor(readonly dir: string) {}

  put(bytes: Uint8Array, name: string): ImageRef {
    if (bytes.length > IMAGE_LIMITS.bytes) throw new ImageError(MSG.tooManyBytes(name))
    const info = readImageInfo(bytes)
    if (!info) throw new ImageError(MSG.notAnImage(name))
    if (Math.max(info.width, info.height) > IMAGE_LIMITS.side || info.width * info.height > IMAGE_LIMITS.pixels) {
      throw new ImageError(MSG.tooLarge(name, info.width, info.height))
    }
    const ref: ImageRef = { sha256: hash(bytes), ...info, bytes: bytes.length, name }
    const path = join(this.dir, ref.sha256)
    if (!existsSync(path) || !this.read(ref)) {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 })
      // A subagent process may store the same image at the same time; a rename is atomic.
      const partial = join(this.dir, `.${randomUUID()}`)
      writeFileSync(partial, bytes, { mode: 0o600 })
      renameSync(partial, path)
    }
    return ref
  }

  addFile(path: string, name: string): ImageRef {
    let bytes: Buffer
    try {
      const stat = statSync(path)
      if (!stat.isFile()) throw new ImageError(MSG.notAnImage(name))
      if (stat.size > IMAGE_LIMITS.bytes) throw new ImageError(MSG.tooManyBytes(name))
      bytes = readFileSync(path)
    } catch (error) {
      throw error instanceof ImageError ? error : new ImageError(MSG.cannotOpen(name))
    }
    return this.put(bytes, name)
  }

  /** The stored bytes; undefined when they are gone or no longer match the hash. */
  read(ref: ImageRef): Buffer | undefined {
    if (!/^[a-f0-9]{64}$/.test(ref.sha256)) return undefined
    try {
      const bytes = readFileSync(join(this.dir, ref.sha256))
      return hash(bytes) === ref.sha256 ? bytes : undefined
    } catch { return undefined }
  }
}

function hash(bytes: Uint8Array): string { return createHash('sha256').update(bytes).digest('hex') }
