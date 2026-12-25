import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { EmbeddedEmbeddingProvider, ModelStore, type ModelAsset } from './embedded.js'
let dir: string
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'embedded-test-')) })
afterEach(async () => { await rm(dir, { recursive: true, force: true }) })
const live = () => new AbortController().signal
const asset = (path: string, text: string): ModelAsset => ({ path, bytes: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex') })

it('does not fetch or create a cache during read-only identity when model is missing', async () => {
  let fetched = 0
  const store = new ModelStore(join(dir, 'model'), [asset('config.json', '{}')], async () => { fetched++; return new Response('{}') })
  const provider = new EmbeddedEmbeddingProvider(store, async () => { throw new Error('not loaded') })
  await expect(provider.identity(live())).rejects.toThrow(/model/i)
  expect(fetched).toBe(0)
  await expect(stat(join(dir, 'model'))).rejects.toMatchObject({ code: 'ENOENT' })
})
it('publishes only checksum-verified complete assets and reuses them offline', async () => {
  let fetched = 0
  const store = new ModelStore(join(dir, 'model'), [asset('config.json', '{}'), asset('onnx/model_quantized.onnx', 'weights')], async url => {
    fetched++; return new Response(String(url).includes('onnx/') ? 'weights' : '{}')
  })
  await store.prepare(live())
  expect(await readFile(join(dir, 'model', 'onnx/model_quantized.onnx'), 'utf8')).toBe('weights')
  await store.prepare(live())
  expect(fetched).toBe(2)
  expect((await readdir(dir)).filter(name => name.includes('.tmp'))).toEqual([])
})
it('rejects corrupt assets and abort without leaving a complete model', async () => {
  const root = join(dir, 'model')
  const store = new ModelStore(root, [asset('config.json', '{}')], async () => new Response('xx'))
  await expect(store.prepare(live())).rejects.toThrow(/checksum/)
  await expect(stat(root)).rejects.toMatchObject({ code: 'ENOENT' })
  const abort = new AbortController(); abort.abort()
  await expect(store.prepare(abort.signal)).rejects.toThrow()
  expect(await readdir(dir)).toEqual([])
})
it('uses query/passage prefixes, validates vectors and keeps one warm runtime', async () => {
  const store = new ModelStore(join(dir, 'model'), [asset('config.json', '{}')], async () => new Response('{}'))
  await store.prepare(live())
  const seen: string[][] = []; let loads = 0, disposed = 0
  const provider = new EmbeddedEmbeddingProvider(store, async () => {
    loads++; return { embed: async texts => { seen.push(texts); return texts.map(() => [0.6, 0.8]) }, dispose: async () => { disposed++ } }
  })
  expect(await provider.embed(['transfer funds'], live(), 'document')).toEqual([[0.6, 0.8]])
  expect(await provider.embed(['chuyển tiền'], live(), 'query')).toEqual([[0.6, 0.8]])
  expect(seen).toEqual([['passage: transfer funds'], ['query: chuyển tiền']])
  expect(loads).toBe(1)
  expect(await provider.identity(live())).toMatchObject({ endpoint: 'embedded:cpu', model: 'Xenova/multilingual-e5-small' })
  await provider.close(); expect(disposed).toBe(1)
})
it('rejects invalid runtime vectors instead of publishing corrupt embeddings', async () => {
  const store = new ModelStore(join(dir, 'model'), [asset('config.json', '{}')], async () => new Response('{}'))
  await store.prepare(live())
  const provider = new EmbeddedEmbeddingProvider(store, async () => ({ embed: async () => [[NaN, 0]], dispose: async () => {} }))
  await expect(provider.embed(['query'], live(), 'query')).rejects.toThrow(/vector/i)
  await provider.close()
})
