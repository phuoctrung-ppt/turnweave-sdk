import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { HttpReranker, OllamaEmbeddingProvider } from './embeddings.js'
import type { SearchHit } from './types.js'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { await Promise.all(cleanups.splice(0).map(cleanup => cleanup())) })
async function fixture(handler: (request: IncomingMessage, response: ServerResponse) => void): Promise<string> {
  const server = createServer(handler)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()) }))
  const address = server.address() as { port: number }
  return `http://127.0.0.1:${address.port}`
}
function json(response: ServerResponse, value: unknown) { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify(value)) }
const signal = () => new AbortController().signal

describe('OllamaEmbeddingProvider', () => {
  it('identifies installed models by digest, normalizing the default latest tag', async () => {
    const endpoint = await fixture((request, response) => {
      expect(request.url).toBe('/api/tags')
      json(response, { models: [{ name: 'embed:latest', model: 'embed:latest', digest: 'sha256:local' }] })
    })
    const provider = new OllamaEmbeddingProvider({ endpoint: `${endpoint}/`, model: 'embed' })
    expect(await provider.identity(signal())).toEqual({ endpoint, model: 'embed:latest', digest: 'sha256:local' })
  })
  it('sends batch input with truncation disabled and returns validated vectors', async () => {
    let body = ''
    const endpoint = await fixture((request, response) => {
      expect(request.url).toBe('/api/embed')
      request.on('data', chunk => { body += chunk })
      request.on('end', () => json(response, { embeddings: [[1, 0], [0, 2]] }))
    })
    const vectors = await new OllamaEmbeddingProvider({ endpoint, model: 'embed:v1' }).embed(['a', 'b'], signal())
    expect(vectors).toEqual([[1, 0], [0, 2]])
    expect(JSON.parse(body)).toEqual({ model: 'embed:v1', input: ['a', 'b'], truncate: false })
  })
  it.each([
    {}, { embeddings: [] }, { embeddings: [[0, 0]] }, { embeddings: [[1, null]] },
    { embeddings: [[1], [1, 2]] }, { embeddings: [[1], [2]] }, { embeddings: [[]] },
  ])('rejects malformed or incomplete embeddings: %j', async payload => {
    const endpoint = await fixture((_request, response) => json(response, payload))
    await expect(new OllamaEmbeddingProvider({ endpoint, model: 'embed' }).embed(['a'], signal())).rejects.toThrow()
  })
  it('rejects missing installed models and invalid configured names', async () => {
    const endpoint = await fixture((_request, response) => json(response, { models: [{ name: 'other:latest', digest: 'abc' }] }))
    await expect(new OllamaEmbeddingProvider({ endpoint, model: 'embed' }).identity(signal())).rejects.toThrow(/installed|available/i)
    for (const model of ['', 'a b', 'a\nb', 'embed\n', ':latest', 'a:']) expect(() => new OllamaEmbeddingProvider({ endpoint, model })).toThrow(/model/i)
  })
  it.each(['http://user:password@localhost:11434', 'http://localhost:11434?secret=1', 'http://localhost:11434#fragment', 'http://localhost:11434?', 'http://localhost:11434#', 'file:///tmp/model'])('rejects unsafe endpoint %s', endpoint => {
    expect(() => new OllamaEmbeddingProvider({ endpoint, model: 'embed' })).toThrow(/endpoint/i)
    expect(() => new HttpReranker({ endpoint })).toThrow(/endpoint/i)
  })
  it('aborts network operations on timeout or explicit cancellation', async () => {
    const endpoint = await fixture(() => {})
    await expect(new OllamaEmbeddingProvider({ endpoint, model: 'embed', timeoutMs: 15 }).embed(['a'], signal())).rejects.toThrow()
    const abort = new AbortController()
    const pending = new OllamaEmbeddingProvider({ endpoint, model: 'embed' }).identity(abort.signal)
    abort.abort()
    await expect(pending).rejects.toThrow()
  })
  it('bounds streamed response bodies and rejects HTTP errors and redirects', async () => {
    const large = await fixture((_request, response) => response.end(' '.repeat(17 * 1024 * 1024)))
    await expect(new OllamaEmbeddingProvider({ endpoint: large, model: 'embed' }).embed(['a'], signal())).rejects.toThrow(/large|limit/i)
    const error = await fixture((_request, response) => { response.statusCode = 500; response.end('server failure') })
    await expect(new OllamaEmbeddingProvider({ endpoint: error, model: 'embed' }).identity(signal())).rejects.toThrow(/500/)
    const redirect = await fixture((_request, response) => { response.writeHead(302, { location: 'http://localhost:1' }); response.end() })
    await expect(new OllamaEmbeddingProvider({ endpoint: redirect, model: 'embed' }).identity(signal())).rejects.toThrow()
  })
})

const hits = [{ symbol: { id: 'a', snippet: 'first' }, score: 2 }, { symbol: { id: 'b', snippet: 'second' }, score: 1 }] as SearchHit[]
describe('HttpReranker', () => {
  it.each(['https://example.com/rerank', 'http://192.168.1.2/rerank', 'http://localhost.example.com/rerank'])('rejects non-loopback reranker endpoint %s', endpoint => {
    expect(() => new HttpReranker({ endpoint })).toThrow(/local|loopback/i)
  })
  it('uses the local TEI contract and preserves original symbols and retrieval scores', async () => {
    let body = ''
    const endpoint = await fixture((request, response) => {
      expect(request.url).toBe('/rerank')
      request.on('data', chunk => { body += chunk })
      request.on('end', () => json(response, [{ index: 1, score: 0.9 }, { index: 0, score: 0.1 }]))
    })
    const ranked = await new HttpReranker({ endpoint: `${endpoint}/rerank` }).rerank('configuration', hits, signal())
    expect(ranked.map(hit => hit.symbol.id)).toEqual(['b', 'a'])
    expect(ranked[0].symbol).toBe(hits[1].symbol)
    expect(ranked[0].rerankScore).toBe(0.9)
    expect(JSON.parse(body)).toMatchObject({ query: 'configuration', truncate: true })
    expect(JSON.parse(body).texts).toHaveLength(2)
  })
  it.each([
    [], [{ index: 0, score: 1 }, { index: 0, score: 2 }], [{ index: 2, score: 1 }, { index: 0, score: 2 }],
    [{ index: 1, score: null }, { index: 0, score: 2 }], { results: [] },
  ].map(payload => ({ payload })))('rejects invalid ranking output: %j', async ({ payload }) => {
    const endpoint = await fixture((_request, response) => json(response, payload))
    await expect(new HttpReranker({ endpoint }).rerank('q', hits, signal())).rejects.toThrow()
  })
})
