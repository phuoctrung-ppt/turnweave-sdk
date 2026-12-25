import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ImageRef, PromptImage } from '@turnweave/gateway'
import { atomicWrite } from './workspace/atomicWrite.js'
import { sha256 } from './workspace/checkpoints.js'
class BlobStore {
  constructor(private readonly dir: string) {}
  private file(hash: string) {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw Error('Invalid blob identifier')
    return join(this.dir, hash)
  }
  async get(hash: string): Promise<Uint8Array> {
    const bytes = await readFile(this.file(hash))
    if (sha256(bytes) !== hash) throw Error('Corrupt stored content')
    return bytes
  }
  async put(bytes: Uint8Array) {
    const hash = sha256(bytes)
    await atomicWrite(this.file(hash), bytes)
    return hash
  }
}
export class ImageStore extends BlobStore {
  async save({ data, ...ref }: PromptImage): Promise<ImageRef> {
    const bytes = Buffer.from(data, 'base64')
    if (bytes.length !== ref.bytes || sha256(bytes) !== ref.sha256) throw Error('Invalid image content')
    await this.put(bytes)
    return ref
  }
  async load(ref: ImageRef): Promise<PromptImage> {
    const bytes = await this.get(ref.sha256)
    if (bytes.length !== ref.bytes) throw Error('Invalid image size')
    return { ...ref, data: Buffer.from(bytes).toString('base64') }
  }
}
