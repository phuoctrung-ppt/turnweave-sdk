import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdir, open, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { rgPath } from '@vscode/ripgrep'
import { isInsideWorkspace } from '../policy/engine.js'
import { TreeSitterSymbolProvider, supportedSource } from './symbols.js'
import { OllamaEmbeddingProvider, HttpReranker } from './embeddings.js'
import { EmbeddedEmbeddingProvider, ModelStore } from './embedded.js'
import { embeddingText, hybridSearch, lexicalSearch } from './retrieval.js'
import { readVectors, searchVectors, writeVectors } from './vector-store.js'
import { GENERATED_IGNORES, looksMinified } from './generated.js'
import type { CodeSearchConfig, CodeSymbol, EmbeddingProvider, IndexManifest, IndexOptions, IndexStatus, IndexedFile, Reranker, SearchOptions, SearchResult, SymbolProvider } from './types.js'

const exec = promisify(execFile)
const MAX_FILE_BYTES = 1024 * 1024
const MAX_TOTAL_BYTES = 64 * 1024 * 1024
const MAX_SYMBOLS = 25000
const GENERATION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
/** Present while a generation is being written; other builders never collect it until it is stale. */
const BUILDING_MARKER = '.building'
/** Longer than the 10 minute build deadline: anything older belongs to a crashed builder. */
const STALE_BUILD_MS = 15 * 60 * 1000
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const identityKey = (identity: NonNullable<IndexManifest['embedding']>['identity']) => JSON.stringify([identity.endpoint, identity.model, identity.digest])
// Files with recognizable credential literals are excluded before parsing or embedding.
const credentialLiteral = /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\b(?:sk-[A-Za-z0-9_-]{20,}|AKIA[A-Z0-9]{16})\b|\b(?:api[_-]?key|access[_-]?token|password|secret)\s*[:=]\s*["'][^"'\r\n]{16,}["']/i

interface Dependencies { symbols?: SymbolProvider; embedding?: EmbeddingProvider; reranker?: Reranker }

/** Write and fsync, so a crash after the rename cannot leave an empty pointer behind. */
async function writeDurably(path: string, content: string): Promise<void> {
  const handle = await open(path, 'w', 0o600)
  try { await handle.writeFile(content); await handle.sync() } finally { await handle.close() }
}

async function isStale(path: string, ageMs = STALE_BUILD_MS): Promise<boolean> {
  try { return Date.now() - (await stat(path)).mtimeMs > ageMs } catch { return true }
}

/** A publish holds this lock only for a rename and a directory sweep; older locks belong to crashed processes. */
const STALE_LOCK_MS = 60_000

/** A lock is abandoned when its owner process is gone, or when it outlived any real publish. */
async function lockAbandoned(lock: string): Promise<boolean> {
  try {
    const pid = Number(await readFile(lock, 'utf8'))
    if (Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid) {
      try { process.kill(pid, 0) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true }
    }
  } catch { /* unreadable or already removed: fall back to age */ }
  return isStale(lock, STALE_LOCK_MS)
}

/**
 * Serialize publish-and-collect across processes, so one builder's sweep can
 * never remove a generation another builder has just made current.
 */
async function withPublishLock<T>(directory: string, signal: AbortSignal, action: () => Promise<T>): Promise<T> {
  const lock = join(directory, 'publish.lock')
  // Wait past the stale age, so a lock left by a killed builder is always reclaimed rather than reported.
  const deadline = Date.now() + STALE_LOCK_MS + 30_000
  for (;;) {
    try {
      const handle = await open(lock, 'wx', 0o600)
      try { await handle.writeFile(String(process.pid)) } finally { await handle.close() }
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if (await lockAbandoned(lock)) { await rm(lock, { force: true }); continue }
      if (Date.now() > deadline) throw new Error('Code index is locked by another build')
      signal.throwIfAborted()
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  }
  try { return await action() } finally { await rm(lock, { force: true }) }
}

async function currentGeneration(directory: string): Promise<string | undefined> {
  try {
    const { generation } = JSON.parse(await readFile(join(directory, 'current.json'), 'utf8')) as { generation?: unknown }
    return typeof generation === 'string' && GENERATION.test(generation) ? generation : undefined
  } catch { return undefined }
}

/**
 * Remove generations that are neither kept nor being built, plus pointer files
 * abandoned by crashed builders. Best effort: a failure only leaves disk usage.
 */
async function collectGenerations(directory: string, keep: ReadonlySet<string>): Promise<void> {
  const root = join(directory, 'generations')
  for (const name of await readdir(root).catch(() => [] as string[])) {
    // Staging directories of crashed builders: never fresh ones, which a live builder is still filling.
    if (name.startsWith('building-')) {
      if (await isStale(join(root, name))) await rm(join(root, name), { recursive: true, force: true }).catch(() => undefined)
      continue
    }
    if (keep.has(name) || !GENERATION.test(name)) continue
    const generationDir = join(root, name)
    const marker = join(generationDir, BUILDING_MARKER)
    if (await stat(marker).then(() => true, () => false) && !await isStale(marker)) continue
    await rm(generationDir, { recursive: true, force: true }).catch(() => undefined)
  }
  for (const name of await readdir(directory).catch(() => [] as string[])) {
    const path = join(directory, name)
    if (/^current\..+\.tmp$/.test(name) && await isStale(path)) await rm(path, { force: true }).catch(() => undefined)
  }
}

export class CodeSearchIndex {
  private readonly symbols: SymbolProvider
  private readonly embedding?: EmbeddingProvider
  private embedded?: EmbeddedEmbeddingProvider
  private readonly reranker?: Reranker
  constructor(private readonly config: CodeSearchConfig, dependencies: Dependencies = {}) {
    this.symbols = dependencies.symbols ?? new TreeSitterSymbolProvider()
    this.embedding = dependencies.embedding
    this.reranker = dependencies.reranker
  }

  private embeddingProvider(timeoutMs = 30000): EmbeddingProvider | undefined {
    if (this.embedding) return this.embedding
    const config = this.config.embedding
    if (config?.backend === 'embedded') return this.embedded ??= new EmbeddedEmbeddingProvider(new ModelStore(config.modelRoot))
    return config ? new OllamaEmbeddingProvider({ ...config, timeoutMs }) : undefined
  }

  async prepareEmbedding(signal: AbortSignal, progress?: (message: string) => void): Promise<void> {
    const provider = this.embeddingProvider()
    if (provider instanceof EmbeddedEmbeddingProvider) {
      if (this.config.embedding?.backend === 'embedded' && this.config.embedding.allowDownload) await provider.store.prepare(signal, progress)
      else await provider.identity(signal)
    } else if (provider) await provider.identity(signal)
  }

  async close(): Promise<void> { await this.embedded?.close() }

  private async location(signal: AbortSignal) {
    signal.throwIfAborted()
    const workspaceRoot = await realpath(this.config.workspaceRoot)
    return { workspaceRoot, directory: join(this.config.cacheRoot, hash(workspaceRoot)) }
  }

  private async load(directory: string, workspaceRoot: string, signal: AbortSignal): Promise<{ manifest?: IndexManifest; warnings: string[] }> {
    try {
      const pointer = JSON.parse(await readFile(join(directory, 'current.json'), { encoding: 'utf8', signal })) as { generation?: unknown }
      if (typeof pointer.generation !== 'string' || !GENERATION.test(pointer.generation)) throw new Error('invalid generation')
      const file = join(directory, 'generations', pointer.generation, 'manifest.json')
      if ((await stat(file)).size > 100 * 1024 * 1024) throw new Error('oversized manifest')
      const manifest: IndexManifest = JSON.parse(await readFile(file, { encoding: 'utf8', signal }))
      if (!validManifest(manifest, workspaceRoot, pointer.generation)) throw new Error('invalid manifest')
      return { manifest, warnings: [] }
    } catch (error) {
      signal.throwIfAborted()
      return { warnings: (error as NodeJS.ErrnoException).code === 'ENOENT' ? [] : ['Code index is invalid; rebuild it with keelson index build.'] }
    }
  }

  async status(signal: AbortSignal): Promise<IndexStatus> {
    const { directory, workspaceRoot } = await this.location(signal)
    const { manifest, warnings } = await this.load(directory, workspaceRoot, signal)
    return statusOf(workspaceRoot, manifest, warnings)
  }

  private async scan(workspaceRoot: string, signal: AbortSignal, previous?: IndexManifest, scope = '.') {
    if (!isInsideWorkspace(workspaceRoot, scope)) throw new Error('Search path is outside workspace')
    const hardIgnores = ['.git', 'node_modules', '.keelson', '.env*', '.npmrc', '.netrc', '*.pem', '*.key', ...GENERATED_IGNORES]
    let stdout: string
    try {
      const result = await exec(rgPath, ['--files', '-0', '--hidden', '--no-require-git', ...[...hardIgnores, ...this.config.ignore].flatMap(pattern => ['--glob', `!${pattern}`]), '--', '.'], {
        cwd: workspaceRoot, signal, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8',
      })
      stdout = result.stdout
    } catch (error) {
      signal.throwIfAborted()
      if ((error as { code?: number | string }).code === 1) stdout = ''
      else throw new Error('Cannot enumerate source files. Reinstall keelson with optionalDependencies for its bundled ripgrep binary and check workspace permissions.')
    }
    const files: Record<string, IndexedFile> = {}
    let skipped = 0, bytes = 0, symbolCount = 0, scanned = 0
    for (const rawPath of stdout.split('\0').filter(Boolean).sort()) {
      signal.throwIfAborted()
      const path = relative(workspaceRoot, resolve(workspaceRoot, rawPath)).split(sep).join('/')
      const scoped = relative(resolve(workspaceRoot, scope), resolve(workspaceRoot, path))
      if (scoped === '..' || scoped.startsWith(`..${sep}`) || isAbsolute(scoped)) continue
      if (!supportedSource(path)) continue
      if (++scanned > 10000) { skipped++; continue }
      try {
        const canonical = await realpath(join(workspaceRoot, path))
        if (!isInsideWorkspace(workspaceRoot, canonical)) { skipped++; continue }
        const info = await stat(canonical)
        if (!info.isFile() || info.size > MAX_FILE_BYTES || bytes + info.size > MAX_TOTAL_BYTES) { skipped++; continue }
        const source = await readFile(canonical, { encoding: 'utf8', signal })
        bytes += Buffer.byteLength(source)
        if (source.includes('\0') || credentialLiteral.test(source)) { skipped++; continue }
        // Minified output is excluded like an ignore rule, so it never counts as a skipped source.
        if (looksMinified(source)) continue
        const contentHash = hash(source)
        const old = previous?.files[path]
        const symbols = old?.hash === contentHash ? old.symbols : await this.symbols.symbols(path, source)
        if (symbolCount + symbols.length > MAX_SYMBOLS) { skipped++; continue }
        symbolCount += symbols.length
        files[path] = { hash: contentHash, symbols }
      } catch (error) {
        signal.throwIfAborted()
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') { skipped++; continue }
        throw error
      }
    }
    return { files, skipped }
  }

  async build(options: IndexOptions): Promise<IndexStatus> {
    const { signal } = options
    const { directory, workspaceRoot } = await this.location(signal)
    const previous = await this.load(directory, workspaceRoot, signal)
    const scan = await this.scan(workspaceRoot, signal, previous.manifest)
    const sameFiles = previous.manifest && previous.manifest.skipped === scan.skipped
      && Object.keys(previous.manifest.files).length === Object.keys(scan.files).length
      && Object.entries(scan.files).every(([path, file]) => previous.manifest!.files[path]?.hash === file.hash)
    if (options.ifUnchanged && sameFiles && !options.embeddings) return statusOf(workspaceRoot, previous.manifest, previous.warnings)
    if (options.ifUnchanged && sameFiles && previous.manifest?.embedding && options.embeddings) {
      try {
        const identity = await this.embeddingProvider()?.identity(signal)
        if (identity && identityKey(identity) === identityKey(previous.manifest.embedding.identity)) return statusOf(workspaceRoot, previous.manifest, previous.warnings)
      } catch { signal.throwIfAborted() }
    }
    const generation = randomUUID(), generationDir = join(directory, 'generations', generation)
    const manifest: IndexManifest = { version: 1, workspaceRoot, generation, createdAt: new Date().toISOString(), ...scan }
    const warnings = [...previous.warnings]
    if (previous.manifest?.embedding && !options.embeddings) warnings.push('The previous hybrid index was replaced by a lexical index; rebuild with --embeddings to restore semantic results.')
    // Stage under a name the collector ignores, so the generation never exists without its marker.
    const staging = join(directory, 'generations', `building-${generation}`)
    await mkdir(staging, { recursive: true, mode: 0o700 })
    await writeFile(join(staging, BUILDING_MARKER), '', { mode: 0o600 })
    await rename(staging, generationDir)
    let published = false
    try {
      if (options.embeddings) {
        try {
          const embedding = this.embeddingProvider()
          if (!embedding) throw new Error('Embedding provider is not configured')
          if (embedding instanceof EmbeddedEmbeddingProvider && this.config.embedding?.backend === 'embedded' && this.config.embedding.allowDownload) await embedding.store.prepare(signal)
          const identity = await embedding.identity(signal)
          const symbols = Object.values(scan.files).flatMap(file => file.symbols)
          const reused = new Map<string, number[]>()
          if (previous.manifest?.embedding && identityKey(previous.manifest.embedding.identity) === identityKey(identity)) {
            const oldVectors = new Map((await readVectors(join(directory, 'generations', previous.manifest.generation, 'vectors'), signal)).map(row => [row.id, row.vector]))
            for (const symbol of Object.values(previous.manifest.files).flatMap(file => file.symbols)) {
              const vector = oldVectors.get(symbol.id)
              if (vector) reused.set(hash(embeddingText(symbol)), vector)
            }
          }
          const rows: { id: string; vector: number[] }[] = []
          const missing: CodeSymbol[] = []
          for (const symbol of symbols) {
            const vector = reused.get(hash(embeddingText(symbol)))
            if (vector) rows.push({ id: symbol.id, vector })
            else missing.push(symbol)
          }
          const batchSize = this.config.embedding?.backend === 'embedded' ? 4 : 16
          for (let offset = 0; offset < missing.length; offset += batchSize) {
            signal.throwIfAborted()
            const batch = missing.slice(offset, offset + batchSize)
            const vectors = await embedding.embed(batch.map(embeddingText), signal, 'document')
            if (vectors.length !== batch.length) throw new Error('Embedding count mismatch')
            batch.forEach((symbol, index) => rows.push({ id: symbol.id, vector: vectors[index] }))
          }
          signal.throwIfAborted()
          if (identityKey(await embedding.identity(signal)) !== identityKey(identity)) throw new Error('Embedding model changed during indexing')
          await writeVectors(join(generationDir, 'vectors'), rows, signal)
          if (rows.length) manifest.embedding = { identity, dimensions: rows[0].vector.length }
        } catch {
          signal.throwIfAborted()
          await rm(join(generationDir, 'vectors'), { recursive: true, force: true })
          warnings.push('Embeddings unavailable or invalid; published a lexical index. Check the local model and rebuild with --embeddings.')
        }
      }
      signal.throwIfAborted()
      await writeFile(join(generationDir, 'manifest.json'), JSON.stringify(manifest), { mode: 0o600, signal })
      const pointer = join(directory, `current.${generation}.tmp`)
      await writeDurably(pointer, JSON.stringify({ generation }))
      signal.throwIfAborted()
      await withPublishLock(directory, signal, async () => {
        const replaced = await currentGeneration(directory)
        await rename(pointer, join(directory, 'current.json'))
        published = true
        await rm(join(generationDir, BUILDING_MARKER), { force: true })
        // Keep the replaced generation for readers that loaded it moments ago; collect everything older.
        await collectGenerations(directory, new Set([generation, ...(replaced ? [replaced] : [])]))
      })
      return statusOf(workspaceRoot, manifest, warnings)
    } finally {
      if (!published) await Promise.all([generationDir, staging].map(path => rm(path, { recursive: true, force: true })))
      await rm(join(directory, `current.${generation}.tmp`), { force: true })
    }
  }

  async search(options: SearchOptions, signal: AbortSignal): Promise<SearchResult> {
    if (!options.query.trim() || options.query.length > 2000) throw new Error('query must contain 1–2000 characters')
    const limit = options.limit ?? 5
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new Error('limit must be an integer from 1 to 20')
    const { directory, workspaceRoot } = await this.location(signal)
    if (!isInsideWorkspace(workspaceRoot, options.path ?? '.')) throw new Error('Search path is outside workspace')
    const loaded = await this.load(directory, workspaceRoot, signal)
    const current = await this.scan(workspaceRoot, signal, loaded.manifest, options.path)
    const symbols = Object.values(current.files).flatMap(file => file.symbols)
    const byId = new Map(symbols.map(symbol => [symbol.id, symbol]))
    const warnings = [...loaded.warnings]
    if (!loaded.manifest) warnings.push('No saved index; using read-only AST lexical search. Run keelson index build --embeddings to enable hybrid retrieval.')
    if (current.skipped) warnings.push(`${current.skipped} source files skipped (ignore, credentials, file or index size limits).`)
    const lexical = lexicalSearch(symbols, options.query, 30)
    let hits = lexical, mode: SearchResult['mode'] = 'lexical'
    if (loaded.manifest?.embedding && (this.embedding || this.config.embedding)) {
      try {
        const embedding = this.embeddingProvider(5000)!
        const identity = await embedding.identity(signal)
        if (identityKey(identity) !== identityKey(loaded.manifest.embedding.identity)) throw new Error('model changed')
        const vectors = await embedding.embed([options.query], signal, 'query')
        if (vectors.length !== 1 || vectors[0].length !== loaded.manifest.embedding.dimensions) throw new Error('model dimensions changed')
        if (identityKey(await embedding.identity(signal)) !== identityKey(identity)) throw new Error('Embedding model changed during query')
        const candidates = await searchVectors(join(directory, 'generations', loaded.manifest.generation, 'vectors'), vectors[0], 30, signal, [...byId.keys()])
        const semantic = candidates.filter(row => byId.has(row.id) && row.score > 0).map(row => ({ symbol: byId.get(row.id)!, score: row.score, vectorScore: row.score }))
        hits = hybridSearch(lexical, semantic, 30)
        mode = 'hybrid'
      } catch {
        signal.throwIfAborted()
        warnings.push('Embedding model unavailable, changed, or vector index invalid; using lexical results. Rebuild with the configured model.')
      }
    } else if (loaded.manifest?.embedding) warnings.push('No embedding provider configured; using lexical results.')
    if (loaded.manifest && Object.entries(current.files).some(([path, file]) => loaded.manifest!.files[path]?.hash !== file.hash)
      || loaded.manifest && !options.path && Object.keys(loaded.manifest.files).some(path => !current.files[path])) {
      warnings.push('Vector index is stale; changed/deleted symbols were excluded from semantic results. Rebuild to update embeddings.')
    }
    if ((this.reranker || this.config.rerankEndpoint) && hits.length) {
      try {
        const reranker = this.reranker ?? new HttpReranker({ endpoint: this.config.rerankEndpoint!, timeoutMs: 5000 })
        hits = await reranker.rerank(options.query, hits.slice(0, 30), signal); mode = 'reranked'
      }
      catch { signal.throwIfAborted(); warnings.push('Reranker unavailable or invalid; using fused/lexical ranking.') }
    }
    signal.throwIfAborted()
    return { indexed: !!loaded.manifest, mode, hits: hits.slice(0, limit), warnings }
  }
}

function statusOf(workspaceRoot: string, manifest: IndexManifest | undefined, warnings: string[]): IndexStatus {
  return { indexed: !!manifest, workspaceRoot, generation: manifest?.generation, files: Object.keys(manifest?.files ?? {}).length,
    symbols: Object.values(manifest?.files ?? {}).reduce((total, file) => total + file.symbols.length, 0), skipped: manifest?.skipped ?? 0,
    embedding: manifest?.embedding, warnings }
}
function validManifest(value: IndexManifest, workspaceRoot: string, generation: string): boolean {
  const object = (value: unknown): value is Record<string, any> => typeof value === 'object' && value !== null && !Array.isArray(value)
  if (!object(value) || value.version !== 1 || value.workspaceRoot !== workspaceRoot || value.generation !== generation || !object(value.files)) return false
  if (value.embedding && (!object(value.embedding.identity) || !['endpoint', 'model', 'digest'].every(key => typeof (value.embedding!.identity as any)[key] === 'string') || !Number.isInteger(value.embedding.dimensions) || value.embedding.dimensions < 1)) return false
  let count = 0
  for (const [path, file] of Object.entries(value.files)) {
    if (isAbsolute(path) || path.split(/[\\/]/).includes('..') || !object(file) || !/^[a-f0-9]{64}$/.test(file.hash) || !Array.isArray(file.symbols)) return false
    for (const symbol of file.symbols) {
      if (++count > MAX_SYMBOLS || !object(symbol) || symbol.path !== path || symbol.contentHash !== file.hash
        || !['id', 'language', 'name', 'qualifiedName', 'kind', 'signature', 'documentation', 'snippet'].every(key => typeof (symbol as unknown as Record<string, unknown>)[key] === 'string')
        || symbol.snippet.length > 2000) return false
      for (const range of [symbol.range, symbol.selectionRange]) {
        if (!object(range) || ![range.start, range.end].every(position => object(position) && Number.isInteger(position.line) && position.line >= 0 && Number.isInteger(position.character) && position.character >= 0)) return false
      }
    }
  }
  return true
}
