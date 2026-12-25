import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, open, readFile, rename, rm, stat, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { EmbeddingIdentity, EmbeddingProvider } from './types.js'

export const EMBEDDED_MODEL = 'Xenova/multilingual-e5-small'
export const MODEL_REVISION = '761b726dd34fb83930e26aab4e9ac3899aa1fa78'
export interface ModelAsset { path: string; bytes: number; sha256: string }
export const MODEL_ASSETS: ModelAsset[] = [
  { path: 'config.json', bytes: 658, sha256: 'cb99455288675345e1a4f411438d5d0adbba5fbd3a67ea4fb03c015433b996c1' },
  { path: 'tokenizer_config.json', bytes: 443, sha256: 'a1d6bc8734a6f635dc158508bef000f8e2e5a759c7d92f984b2c86e5ff53425b' },
  { path: 'special_tokens_map.json', bytes: 167, sha256: 'd05497f1da52c5e09554c0cd874037a083e1dc1b9cfd48034d1c717f1afc07a7' },
  { path: 'tokenizer.json', bytes: 17082730, sha256: '0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39' },
  { path: 'onnx/model_quantized.onnx', bytes: 118308185, sha256: 'f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193' },
]

/** Only prepare() writes/downloads. verify(), identity() and embed() are offline. */
export class ModelStore {
  private verified?: string
  constructor(readonly root: string, private readonly assets = MODEL_ASSETS, private readonly fetcher: typeof fetch = fetch) {}
  async verify(signal: AbortSignal): Promise<string> {
    signal.throwIfAborted()
    try {
      const fingerprints = []
      for (const asset of this.assets) {
        const info = await stat(join(this.root, asset.path))
        if (!info.isFile() || info.size !== asset.bytes) throw new Error('invalid model size')
        fingerprints.push(`${info.size}:${info.mtimeMs}:${info.ctimeMs}:${info.ino}`)
      }
      const fingerprint = fingerprints.join('|')
      if (fingerprint !== this.verified) {
        for (const asset of this.assets) {
          const digest = createHash('sha256')
          for await (const chunk of createReadStream(join(this.root, asset.path), { signal })) digest.update(chunk)
          if (digest.digest('hex') !== asset.sha256) throw new Error('model checksum mismatch')
        }
        this.verified = fingerprint
      }
      return this.root
    } catch (error) {
      signal.throwIfAborted()
      throw new Error('Embedded model missing or invalid. Allow the background model download or provide a verified local model directory.', { cause: error })
    }
  }
  async prepare(signal: AbortSignal, progress?: (message: string) => void): Promise<void> {
    signal.throwIfAborted()
    try { await this.verify(signal); return } catch { signal.throwIfAborted() }
    await mkdir(dirname(this.root), { recursive: true, mode: 0o700 })
    const lockPath = `${this.root}.lock`
    let lock: Awaited<ReturnType<typeof open>>
    const deadline = Date.now() + 10 * 60 * 1000
    for (;;) {
      signal.throwIfAborted()
      try { lock = await open(lockPath, 'wx', 0o600); await lock.writeFile(String(process.pid)); break }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        try {
          const pid = Number(await readFile(lockPath, 'utf8'))
          if (Number.isInteger(pid) && pid > 0) {
            try { process.kill(pid, 0) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') { await unlink(lockPath); continue } }
          }
        } catch { /* Another owner may be publishing its lock. */ }
        if (Date.now() > deadline) throw new Error('Timed out waiting for embedded model download')
        await delay(100, undefined, { signal })
        try { await this.verify(signal); return } catch { signal.throwIfAborted() }
      }
    }
    const staging = `${this.root}.${randomUUID()}.tmp`
    try {
      try { await this.verify(signal); return } catch { signal.throwIfAborted() }
      await mkdir(staging, { mode: 0o700 })
      for (const [index, asset] of this.assets.entries()) {
        signal.throwIfAborted()
        progress?.(`Downloading local embedding model (${index + 1}/${this.assets.length})`)
        const response = await this.fetcher(`https://huggingface.co/${EMBEDDED_MODEL}/resolve/${MODEL_REVISION}/${asset.path}`, {
          signal: AbortSignal.any([signal, AbortSignal.timeout(120000)]), redirect: 'follow', credentials: 'omit',
        })
        if (!response.ok || !response.body) { await response.body?.cancel(); throw new Error('Embedding model download failed') }
        const path = join(staging, asset.path)
        await mkdir(dirname(path), { recursive: true, mode: 0o700 })
        const file = await open(path, 'wx', 0o600), digest = createHash('sha256')
        let bytes = 0
        try {
          for await (const raw of response.body) {
            signal.throwIfAborted()
            bytes += raw.byteLength
            if (bytes > asset.bytes) throw new Error('Embedding model size/checksum mismatch')
            digest.update(raw)
            await file.writeFile(raw)
          }
        } finally { await file.close() }
        if (bytes !== asset.bytes || digest.digest('hex') !== asset.sha256) throw new Error('Embedding model checksum mismatch')
      }
      signal.throwIfAborted()
      // Never delete a user-supplied or corrupt directory to make room.
      await rename(staging, this.root)
      await this.verify(signal)
    } finally {
      await rm(staging, { recursive: true, force: true })
      await lock.close(); await unlink(lockPath).catch(() => {})
    }
  }
}

export interface EmbeddingRuntime { embed(texts: string[]): Promise<number[][]>; dispose(): Promise<void> }
export type RuntimeLoader = (directory: string) => Promise<EmbeddingRuntime>
async function loadRuntime(directory: string): Promise<EmbeddingRuntime> {
  const { env, pipeline } = await import('@huggingface/transformers')
  env.allowRemoteModels = false; env.allowLocalModels = true; env.useFSCache = false; env.useWasmCache = false
  const extractor = await pipeline('feature-extraction', directory, {
    local_files_only: true, device: 'cpu', dtype: 'q8',
    session_options: { intraOpNumThreads: 2, interOpNumThreads: 1 },
  })
  return {
    async embed(texts) {
      const output = await extractor(texts, { pooling: 'mean', normalize: true })
      return output.tolist() as number[][]
    },
    async dispose() { await extractor.dispose() },
  }
}
export class EmbeddedEmbeddingProvider implements EmbeddingProvider {
  private runtime?: Promise<EmbeddingRuntime>
  constructor(readonly store: ModelStore, private readonly loader: RuntimeLoader = loadRuntime) {}
  async identity(signal: AbortSignal): Promise<EmbeddingIdentity> {
    await this.store.verify(signal)
    return { endpoint: 'embedded:cpu', model: EMBEDDED_MODEL, digest: `${MODEL_REVISION}:transformers4.3.2:q8:mean:l2:e5-prefix:512` }
  }
  async embed(texts: string[], signal: AbortSignal, purpose: 'query' | 'document' = 'document'): Promise<number[][]> {
    const root = await this.store.verify(signal)
    this.runtime ??= this.loader(root).catch(error => { this.runtime = undefined; throw error })
    const runtime = await this.runtime
    signal.throwIfAborted()
    const vectors = await runtime.embed(texts.map(text => `${purpose === 'query' ? 'query' : 'passage'}: ${text}`))
    signal.throwIfAborted()
    const dimensions = vectors[0]?.length
    if (vectors.length !== texts.length || !dimensions || vectors.some(v => v.length !== dimensions || v.some(n => !Number.isFinite(n)) || !v.some(n => n !== 0))) throw new Error('Invalid embedded vectors')
    return vectors.map(vector => { const norm = Math.hypot(...vector); return vector.map(n => n / norm) })
  }
  async close(): Promise<void> { const runtime = this.runtime; this.runtime = undefined; await (await runtime)?.dispose() }
}
