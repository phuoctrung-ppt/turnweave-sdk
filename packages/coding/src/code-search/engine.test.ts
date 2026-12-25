import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, readdir, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CodeSearchIndex } from './engine.js'
import { TreeSitterSymbolProvider } from './symbols.js'
import type { CodeSearchConfig, EmbeddingProvider } from './types.js'

let root: string, cache: string, dir: string
const live = () => new AbortController().signal
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'code-index-')); root = join(dir, 'repo'); cache = join(dir, 'cache'); await mkdir(root) })
afterEach(async () => { await rm(dir, { recursive: true, force: true }) })
const config = (): CodeSearchConfig => ({ workspaceRoot: root, cacheRoot: cache, ignore: ['ignored.ts'] })
async function source(path: string, text: string) { await mkdir(join(root, path, '..'), { recursive: true }); await writeFile(join(root, path), text) }
function embedding() {
  let digest = 'model-v1'
  const calls: string[][] = []
  const provider: EmbeddingProvider = {
    identity: async () => ({ endpoint: 'http://localhost:11434', model: 'test', digest }),
    embed: async texts => { calls.push(texts); return texts.map(text => text.includes('cancelOrder') ? [0, 1] : [1, 0]) },
  }
  return { provider, calls, changeModel() { digest = 'model-v2' } }
}

describe('code search index', () => {
  it('keeps only the current and previous generations and skips unchanged rebuilds', async () => {
    await source('a.ts', 'export function first() {}')
    const index = new CodeSearchIndex(config())
    const generations = async () => {
      const [directory] = await readdir(cache)
      return readdir(join(cache, directory, 'generations'))
    }
    const first = await index.build({ signal: live() })
    expect((await index.build({ ifUnchanged: true, signal: live() })).generation).toBe(first.generation)
    expect(await generations()).toHaveLength(1)
    for (let n = 0; n < 3; n++) await index.build({ signal: live() })
    const last = await index.build({ signal: live() })
    const kept = await generations()
    expect(kept).toHaveLength(2)
    expect(kept).toContain(last.generation)
  })

  it('never collects a generation another builder is still writing, unless it is stale', async () => {
    await source('a.ts', 'export function first() {}')
    const index = new CodeSearchIndex(config())
    await index.build({ signal: live() })
    const [directory] = await readdir(cache)
    const root = join(cache, directory, 'generations')
    const inFlight = join(root, '11111111-1111-4111-8111-111111111111')
    const crashed = join(root, '22222222-2222-4222-8222-222222222222')
    for (const path of [inFlight, crashed]) { await mkdir(path); await writeFile(join(path, '.building'), '') }
    const old = new Date(Date.now() - 60 * 60 * 1000)
    await utimes(join(crashed, '.building'), old, old)
    await index.build({ signal: live() })
    const kept = await readdir(root)
    expect(kept).toContain('11111111-1111-4111-8111-111111111111')
    expect(kept).not.toContain('22222222-2222-4222-8222-222222222222')
  })

  it('searches AST symbols without writing an index in a read-only query', async () => {
    await source('bank.ts', '/** Move money between accounts. */\nexport function transferFunds() { return 42 }')
    const index = new CodeSearchIndex(config())
    const result = await index.search({ query: 'transferFunds' }, live())
    expect(result).toMatchObject({ indexed: false, mode: 'lexical', hits: [{ symbol: { name: 'transferFunds', path: 'bank.ts' } }] })
    expect(result.hits[0].symbol.range.start.line).toBe(1)
    await expect(stat(cache)).rejects.toMatchObject({ code: 'ENOENT' })
    expect((await index.status(live())).indexed).toBe(false)
  })

  it('honors ignore, symlink boundaries and credential exclusions before indexing or embedding', async () => {
    await source('ok.ts', 'export function safeFunction() {}')
    await source('ignored.ts', 'export function hiddenFunction() {}')
    await source('.gitignore', 'gitIgnored.ts\n')
    await source('gitIgnored.ts', 'export function hiddenFunction() {}')
    await source('.keelson/private.ts', 'export function hiddenFunction() {}')
    await source('secret.ts', 'const token = "sk-abcdefghijklmnopqrstuv0123456789"; export function hiddenFunction() {}')
    const outside = join(dir, 'outside.ts'); await writeFile(outside, 'export function hiddenFunction() {}')
    await symlink(outside, join(root, 'linked.ts'))
    const e = embedding(), index = new CodeSearchIndex(config(), { embedding: e.provider })
    const status = await index.build({ embeddings: true, signal: live() })
    expect(status.symbols).toBe(1)
    expect(e.calls.flat().join('\n')).not.toContain('hiddenFunction')
    expect((await index.search({ query: 'hiddenFunction' }, live())).hits.every(hit => hit.symbol.name === 'safeFunction')).toBe(true)
  })

  it('excludes minified, bundled and vendored sources by name and by content', async () => {
    await source('src/app.ts', 'export function realArchitecture() {}')
    await source('site/src/assets/vendor/three.module.js', 'export class Matrix4 { makeScale(t, e, n) { return this } }')
    await source('lib/vendors/x.ts', 'export function vendoredHelper() {}')
    await source('third_party/y.ts', 'export function vendoredHelper() {}')
    await source('_site/z.js', 'export function vendoredHelper() {}')
    await source('assets/three.module.min.js', 'export class Matrix4 { makeScale(t, e, n) { return this } }')
    await source('assets/lib.min.mjs', 'export function vendoredHelper() {}')
    await source('assets/app.bundle.js', 'export function vendoredHelper() {}')
    // Minified without a telltale name: one very long line.
    await source('assets/packed.js', `export class Packed { makeScale(t,e,n){return this.set(t,0,0,0,e,0,0,0,n)} ${'x(){return 1}'.repeat(120)} }`)
    // Long but ordinary file with one long string literal line stays indexed only if under the threshold.
    await source('src/data.ts', `export function normalSource() {}\nexport const banner = "${'a'.repeat(400)}"\n`)
    const e = embedding(), index = new CodeSearchIndex(config(), { embedding: e.provider })
    const status = await index.build({ embeddings: true, signal: live() })
    expect(status.files).toBe(2)
    expect(status.skipped).toBe(0)
    const embedded = e.calls.flat().join('\n')
    expect(embedded).not.toMatch(/makeScale|vendoredHelper/)
    const names = (await index.search({ query: 'makeScale vendoredHelper realArchitecture' }, live())).hits.map(hit => hit.symbol.name)
    expect(names).not.toContain('makeScale')
    expect(names).not.toContain('vendoredHelper')
  })

  it('drops vendored files from an index built before they were excluded', async () => {
    await source('src/app.ts', 'export function realArchitecture() {}')
    const e = embedding(), index = new CodeSearchIndex(config(), { embedding: e.provider })
    const first = await index.build({ embeddings: true, signal: live() })
    // Simulate an old index that still contains a vendor file.
    const { createHash } = await import('node:crypto')
    const { realpath } = await import('node:fs/promises')
    const manifestPath = join(cache, createHash('sha256').update(await realpath(root)).digest('hex'), 'generations', first.generation!, 'manifest.json')
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
    const symbol = { ...Object.values(manifest.files as Record<string, { symbols: any[] }>)[0].symbols[0], path: 'vendor/old.min.js', name: 'makeScale', id: 'old' }
    manifest.files['vendor/old.min.js'] = { hash: symbol.contentHash, symbols: [symbol] }
    await writeFile(manifestPath, JSON.stringify(manifest))
    await source('vendor/old.min.js', 'export function makeScale() {}')
    expect((await index.search({ query: 'makeScale' }, live())).hits.map(hit => hit.symbol.name)).not.toContain('makeScale')
    const rebuilt = await index.build({ embeddings: true, ifUnchanged: true, signal: live() })
    expect(rebuilt.generation).not.toBe(first.generation)
    expect(rebuilt.files).toBe(1)
  })

  it('persists hybrid retrieval and reuses unchanged symbols and vectors on incremental builds', async () => {
    await source('bank.ts', 'export function transferFunds() { return "ledger" }\nexport function cancelOrder() { return "shopping" }')
    const e = embedding(), symbols = new TreeSitterSymbolProvider(), parse = vi.spyOn(symbols, 'symbols')
    const index = new CodeSearchIndex(config(), { embedding: e.provider, symbols })
    const first = await index.build({ embeddings: true, signal: live() })
    expect(first).toMatchObject({ indexed: true, files: 1, symbols: 2, embedding: { dimensions: 2 } })
    expect(e.calls).toHaveLength(1)
    await index.build({ embeddings: true, signal: live() })
    expect(e.calls).toHaveLength(1)
    expect(parse).toHaveBeenCalledTimes(1)
    const result = await index.search({ query: 'chuyển khoản giữa tài khoản' }, live())
    expect(result.mode).toBe('hybrid')
    expect(result.hits[0].symbol.name).toBe('transferFunds')
    expect(result.hits[0].vectorScore).toBeCloseTo(1)
  })

  it('never returns stale, deleted, or out-of-scope symbols from old vectors', async () => {
    await source('a.ts', 'export function transferFunds() { return "old" }')
    await source('gone.ts', 'export function cancelOrder() {}')
    const e = embedding(), index = new CodeSearchIndex(config(), { embedding: e.provider })
    const before = await index.build({ embeddings: true, signal: live() })
    await source('a.ts', 'export function transferFundsV2() { return "new" }')
    await rm(join(root, 'gone.ts'))
    const result = await index.search({ query: 'transferFunds' }, live())
    expect(result.hits.map(hit => hit.symbol.name)).toEqual(['transferFundsV2'])
    expect(result.warnings.join(' ')).toMatch(/stale/i)
    expect((await index.status(live())).generation).toBe(before.generation)
    await expect(index.search({ query: 'old', path: '../' }, live())).rejects.toThrow(/workspace/i)
  })

  it('falls back to lexical on missing or changed embedding models without mixing dimensions', async () => {
    await source('a.ts', 'export function transferFunds() {}')
    const e = embedding(), index = new CodeSearchIndex(config(), { embedding: e.provider })
    await index.build({ embeddings: true, signal: live() })
    e.changeModel()
    const changed = await index.search({ query: 'transferFunds' }, live())
    expect(changed.mode).toBe('lexical')
    expect(changed.warnings.join(' ')).toMatch(/model/i)
    const offline: EmbeddingProvider = { identity: async () => { throw new Error('offline') }, embed: async () => { throw new Error('must not run') } }
    const result = await new CodeSearchIndex(config(), { embedding: offline }).search({ query: 'transferFunds' }, live())
    expect(result.hits[0].symbol.name).toBe('transferFunds')
    expect(result.mode).toBe('lexical')
  })

  it('isolates indexes by canonical workspace and refuses cancelled builds before publication', async () => {
    await source('a.ts', 'export function alphaPrivate() {}')
    const index = new CodeSearchIndex(config())
    await index.build({ signal: live() })
    const other = join(dir, 'other'); await mkdir(other); await writeFile(join(other, 'a.ts'), 'export function betaPublic() {}')
    const second = new CodeSearchIndex({ ...config(), workspaceRoot: other })
    expect((await second.status(live())).indexed).toBe(false)
    expect((await second.search({ query: 'alphaPrivate' }, live())).hits).toEqual([])
    const controller = new AbortController(); controller.abort()
    await expect(second.build({ signal: controller.signal })).rejects.toThrow()
    expect((await second.status(live())).indexed).toBe(false)
  })
  it('keeps the previous generation visible when a later embedding build is cancelled', async () => {
    await source('a.ts', 'export function original() {}')
    const index = new CodeSearchIndex(config())
    const first = await index.build({ signal: live() })
    await source('a.ts', 'export function revised() {}')
    let entered!: () => void
    const ready = new Promise<void>(resolve => { entered = resolve })
    const controller = new AbortController()
    const provider: EmbeddingProvider = {
      identity: async () => ({ endpoint: 'http://localhost:11434', model: 'test', digest: 'v1' }),
      embed: async (_texts, signal) => { entered(); await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true })); signal.throwIfAborted(); return [] },
    }
    const building = new CodeSearchIndex(config(), { embedding: provider }).build({ embeddings: true, signal: controller.signal })
    const rejected = expect(building).rejects.toThrow()
    await ready; controller.abort(); await rejected
    expect((await index.status(live())).generation).toBe(first.generation)
    expect((await index.search({ query: 'revised' }, live())).hits[0].symbol.name).toBe('revised')
  })

  it('publishes complete generations under concurrent rebuilds and handles corrupt pointers read-only', async () => {
    await source('a.ts', 'export function found() {}')
    const index = new CodeSearchIndex(config())
    const builds = await Promise.all([index.build({ signal: live() }), index.build({ signal: live() })])
    expect(builds.map(build => build.generation)).toContain((await index.status(live())).generation)
    const { createHash } = await import('node:crypto')
    const { realpath } = await import('node:fs/promises')
    const pointer = join(cache, createHash('sha256').update(await realpath(root)).digest('hex'), 'current.json')
    await writeFile(pointer, '{"generation":"../../outside"}')
    const result = await index.search({ query: 'found' }, live())
    expect(result).toMatchObject({ indexed: false, hits: [{ symbol: { name: 'found' } }] })
    expect(result.warnings.join(' ')).toContain('invalid')
    expect(await readFile(pointer, 'utf8')).toBe('{"generation":"../../outside"}')
  })

  it('keeps every persisted cache file unchanged during hybrid queries', async () => {
    await source('bank.ts', 'export function transferFunds() {}')
    const e = embedding(), index = new CodeSearchIndex(config(), { embedding: e.provider })
    await index.build({ embeddings: true, signal: live() })
    const { readdir } = await import('node:fs/promises')
    async function snapshot(directory: string): Promise<Record<string, string>> {
      const files: Record<string, string> = {}
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name)
        if (entry.isDirectory()) Object.assign(files, await snapshot(path))
        else files[path] = `${(await stat(path)).mtimeMs}:${(await readFile(path)).toString('hex')}`
      }
      return files
    }
    const before = await snapshot(cache)
    expect((await index.search({ query: 'transferFunds' }, live())).mode).toBe('hybrid')
    expect(await snapshot(cache)).toEqual(before)
  })

  it('keeps lexical queries and status usable when optional embedding configuration is invalid', async () => {
    await source('a.ts', 'export function validSource() {}')
    const index = new CodeSearchIndex({ ...config(), embedding: { endpoint: 'http://localhost:11434', model: 'invalid model name' } })
    expect((await index.status(live())).indexed).toBe(false)
    expect((await index.search({ query: 'validSource' }, live())).hits[0].symbol.name).toBe('validSource')
    const built = await index.build({ embeddings: true, signal: live() })
    expect(built.indexed).toBe(true)
    expect(built.embedding).toBeUndefined()
    expect(built.warnings.join(' ')).toContain('Embeddings unavailable')
  })

})

it('keeps the current generation for unchanged automatic builds and uses the query embedding purpose', async () => {
  await source('bank.ts', 'export function transferFunds() { return 42 }')
  const e = embedding(), purposes: string[] = []
  const provider: EmbeddingProvider = { ...e.provider, embed: async (texts, signal, purpose) => { purposes.push(purpose ?? ''); return e.provider.embed(texts, signal) } }
  const index = new CodeSearchIndex(config(), { embedding: provider })
  const first = await index.build({ embeddings: true, signal: live(), ifUnchanged: true })
  const second = await index.build({ embeddings: true, signal: live(), ifUnchanged: true })
  expect(second.generation).toBe(first.generation)
  await index.search({ query: 'transferFunds' }, live())
  expect(purposes).toEqual(['document', 'query'])
  await source('bank.ts', 'export function validateBalance() { return 42 }')
  const third = await index.build({ embeddings: true, signal: live(), ifUnchanged: true })
  expect(third.generation).not.toBe(first.generation)
})
