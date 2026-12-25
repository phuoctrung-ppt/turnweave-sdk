import { describe, expect, it } from 'vitest'
import { embeddingText, hybridSearch, lexicalSearch } from './retrieval.js'
import type { CodeSymbol } from './types.js'

function symbol(name: string, documentation = ''): CodeSymbol {
  return { id: name, path: 'src/example.ts', language: 'typescript', name, qualifiedName: name,
    kind: 'function', range: { start: { line: 0, character: 0 }, end: { line: 1, character: 0 } },
    selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: name.length } },
    signature: `function ${name}()`, documentation, snippet: 'return true', contentHash: name }
}

describe('lexical retrieval', () => {
  it('finds camel and snake identifiers and rewards exact identifier matches', () => {
    const exact = symbol('getHTTPResponse'), snake = symbol('get_http_response')
    const unrelated = symbol('writeFile', 'Writes file to disk')
    expect(lexicalSearch([unrelated, snake, exact], 'getHTTPResponse').map(hit => hit.symbol.name)).toEqual(['getHTTPResponse', 'get_http_response'])
    expect(lexicalSearch([exact, snake], 'http response')).toHaveLength(2)
    expect(lexicalSearch([unrelated], 'network')).toEqual([])
  })
  it('uses document frequency and supports stable limits and empty queries', () => {
    const values = [symbol('first', 'cache parser'), symbol('second', 'cache'), symbol('third', 'cache')]
    expect(lexicalSearch(values, 'parser cache', 1)[0].symbol.name).toBe('first')
    expect(lexicalSearch(values, 'cache', 0)).toEqual([])
    expect(lexicalSearch(values, '  ')).toEqual([])
    expect(lexicalSearch(values, 'cache').every(hit => hit.score > 0 && hit.lexicalScore === hit.score)).toBe(true)
  })
  it('preserves BM25 scores for multiple query terms with shared and distinct document frequencies', () => {
    const values = [symbol('first', 'cache parser'), symbol('second', 'cache'), symbol('third', 'cache')]
    const hits = lexicalSearch(values, 'parser cache')
    const idfParser = Math.log(1 + (3 - 1 + 0.5) / (1 + 0.5))
    const idfCache = Math.log(1 + (3 - 3 + 0.5) / (3 + 0.5))
    expect(hits.map(hit => hit.symbol.name)).toEqual(['first', 'second', 'third'])
    expect(hits[0].score).toBeCloseTo(1.0857056576056028, 10)
    expect(hits[1].score).toBeCloseTo(0.1353171021841373, 10)
    expect(hits[2].score).toBeCloseTo(0.1353171021841373, 10)
    expect(idfParser).toBeGreaterThan(idfCache)
  })
  it('keeps BM25 scores stable when a query has more distinct terms than a document', () => {
    const values = [symbol('cacheStore', 'cache parser'), symbol('parser', 'parse cache')]
    const hits = lexicalSearch(values, 'cache parser cacheStore parser unknown alpha beta gamma delta epsilon zeta eta theta', 2)
    expect(hits.map(hit => hit.symbol.name)).toEqual(['cacheStore', 'parser'])
    expect(hits.map(hit => hit.score)).toEqual([expect.closeTo(1.5379810291493192, 10), expect.closeTo(0.48580097782636394, 10)])
  })
  it('keeps BM25 scores stable for multi-term queries with absent terms', () => {
    const values = [symbol('cacheStore', 'cache parser'), symbol('parser', 'parse cache')]
    const hits = lexicalSearch(values, 'cache parser cacheStore parser unknown extra terms')
    expect(hits.map(hit => hit.symbol.name)).toEqual(['cacheStore', 'parser'])
    expect(hits[0].score).toBeCloseTo(1.5379810291493192, 10)
    expect(hits[1].score).toBeCloseTo(0.48580097782636394, 10)
  })
})

describe('hybrid retrieval', () => {
  it('fuses ranks across scales, deduplicates each list, and preserves score provenance', () => {
    const a = symbol('a'), b = symbol('b'), c = symbol('c')
    const hits = hybridSearch([{ symbol: a, score: 1000 }, { symbol: b, score: 10 }, { symbol: b, score: 9 }],
      [{ symbol: b, score: 0.9 }, { symbol: c, score: 0.8 }])
    expect(hits.map(hit => hit.symbol.id)).toEqual(['b', 'a', 'c'])
    expect(hits[0].lexicalScore).toBe(10)
    expect(hits[0].vectorScore).toBe(0.9)
    expect(hits[0].score).toBeCloseTo(1 / 62 + 1 / 61)
    expect(hybridSearch([{ symbol: a, score: 1 }], [{ symbol: c, score: 1 }], 1)[0].symbol).toBe(a)
  })
})

it('includes symbol context with a bounded embedding payload', () => {
  const source = symbol('parseConfig', 'Reads configuration')
  const text = embeddingText(source)
  expect(text).toContain('src/example.ts')
  expect(text).toContain('parseConfig')
  expect(text).toContain('Reads configuration')
  expect(text).toContain('return true')
  expect(embeddingText({ ...source, snippet: 'x'.repeat(10000) }).length).toBeLessThanOrEqual(4000)
})
