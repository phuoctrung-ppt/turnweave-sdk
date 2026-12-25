import type { EmbeddingIdentity, EmbeddingProvider, Reranker, SearchHit } from './types.js'
import { embeddingText } from './retrieval.js'

const MAX_RESPONSE_BYTES = 16 * 1024 * 1024

function endpointURL(endpoint: string): URL {
  let url: URL
  try { url = new URL(endpoint) } catch { throw new Error('Invalid HTTP endpoint') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.href.includes('?') || url.href.includes('#')) {
    throw new Error('HTTP endpoint must not contain credentials, a query, or a fragment')
  }
  return url
}

function timeoutValue(value = 30_000): number {
  if (!Number.isInteger(value) || value <= 0 || value > 2_147_483_647) throw new Error('Invalid HTTP timeout')
  return value
}

async function requestJSON(url: URL, signal: AbortSignal, timeoutMs: number, payload?: unknown): Promise<unknown> {
  signal.throwIfAborted()
  const timeout = new AbortController()
  const timer = setTimeout(() => timeout.abort(new Error('HTTP request timed out')), timeoutMs)
  timer.unref()
  try {
    const response = await fetch(url, {
      method: payload === undefined ? 'GET' : 'POST',
      headers: payload === undefined ? undefined : { 'content-type': 'application/json' },
      body: payload === undefined ? undefined : JSON.stringify(payload),
      signal: AbortSignal.any([signal, timeout.signal]), redirect: 'error',
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error(`HTTP request failed (${response.status})`)
    }
    if (Number(response.headers.get('content-length')) > MAX_RESPONSE_BYTES) {
      await response.body?.cancel()
      throw new Error('HTTP response exceeds size limit')
    }
    if (!response.body) throw new Error('Missing HTTP response body')
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let length = 0
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        length += value.byteLength
        if (length > MAX_RESPONSE_BYTES) throw new Error('HTTP response exceeds size limit')
        chunks.push(value)
      }
    } catch (error) {
      await reader.cancel().catch(() => {})
      throw error
    } finally { reader.releaseLock() }
    return JSON.parse(Buffer.concat(chunks, length).toString('utf8')) as unknown
  } finally { clearTimeout(timer) }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeModel(model: string): string {
  if (typeof model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._/-]*(?::[a-zA-Z0-9][a-zA-Z0-9._-]*)?$/.test(model)
    || model.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('Invalid embedding model name')
  return model.includes(':') ? model : `${model}:latest`
}

function validVectors(value: unknown, count: number): value is number[][] {
  if (!Array.isArray(value) || value.length !== count) return false
  let dimensions = 0
  return value.every(vector => {
    if (!Array.isArray(vector) || !vector.length || (dimensions !== 0 && vector.length !== dimensions)) return false
    dimensions = vector.length
    return vector.every(component => typeof component === 'number' && Number.isFinite(component)) && vector.some(component => component !== 0)
  })
}

/** Uses only the configured Ollama server; it never pulls or substitutes models. */
export class OllamaEmbeddingProvider implements EmbeddingProvider {
  private readonly endpoint: string
  private readonly model: string
  private readonly requestedModel: string
  private readonly timeoutMs: number

  constructor(options: { endpoint: string; model: string; timeoutMs?: number }) {
    this.endpoint = endpointURL(options.endpoint).href.replace(/\/$/, '')
    this.model = normalizeModel(options.model)
    this.requestedModel = options.model
    this.timeoutMs = timeoutValue(options.timeoutMs)
  }

  async identity(signal: AbortSignal): Promise<EmbeddingIdentity> {
    const response = await requestJSON(new URL(`${this.endpoint}/api/tags`), signal, this.timeoutMs)
    if (!record(response) || !Array.isArray(response.models)) throw new Error('Invalid Ollama model list')
    const installed = response.models.find(value => {
      if (!record(value)) return false
      const name = typeof value.name === 'string' ? value.name : value.model
      if (typeof name !== 'string') return false
      try { return normalizeModel(name) === this.model } catch { return false }
    })
    if (!record(installed) || typeof installed.digest !== 'string' || !installed.digest.trim()) {
      throw new Error('Embedding model is not installed or its digest is unavailable')
    }
    return { endpoint: this.endpoint, model: this.model, digest: installed.digest }
  }

  async embed(texts: string[], signal: AbortSignal): Promise<number[][]> {
    signal.throwIfAborted()
    if (!Array.isArray(texts) || texts.some(text => typeof text !== 'string')) throw new Error('Invalid embedding input')
    if (!texts.length) return []
    const response = await requestJSON(new URL(`${this.endpoint}/api/embed`), signal, this.timeoutMs,
      { model: this.requestedModel, input: texts, truncate: false })
    if (!record(response) || !validVectors(response.embeddings, texts.length)) throw new Error('Invalid embedding vectors or count')
    return response.embeddings
  }
}

/** Explicitly configured TEI-compatible HTTP reranker. */
export class HttpReranker implements Reranker {
  private readonly endpoint: URL
  private readonly timeoutMs: number

  constructor(options: { endpoint: string; timeoutMs?: number }) {
    this.endpoint = endpointURL(options.endpoint)
    const hostname = this.endpoint.hostname.toLowerCase()
    if (hostname !== 'localhost' && hostname !== '[::1]' && !/^127(?:\.\d{1,3}){3}$/.test(hostname)) {
      throw new Error('Reranker endpoint must use a local loopback address')
    }
    if (this.endpoint.pathname === '/') this.endpoint.pathname = '/rerank'
    this.timeoutMs = timeoutValue(options.timeoutMs)
  }

  async rerank(query: string, hits: SearchHit[], signal: AbortSignal): Promise<SearchHit[]> {
    signal.throwIfAborted()
    if (!hits.length) return []
    const response = await requestJSON(this.endpoint, signal, this.timeoutMs,
      { query, texts: hits.map(hit => embeddingText(hit.symbol)), truncate: true })
    if (!Array.isArray(response) || response.length !== hits.length) throw new Error('Invalid reranker result count')
    const seen = new Set<number>()
    const ranked: SearchHit[] = []
    for (const value of response) {
      if (!record(value) || typeof value.index !== 'number' || !Number.isInteger(value.index)
        || value.index < 0 || value.index >= hits.length || seen.has(value.index)
        || typeof value.score !== 'number' || !Number.isFinite(value.score)) throw new Error('Invalid reranker result')
      seen.add(value.index)
      ranked.push({ ...hits[value.index], score: value.score, rerankScore: value.score })
    }
    return ranked.sort((a, b) => b.score - a.score)
  }
}
