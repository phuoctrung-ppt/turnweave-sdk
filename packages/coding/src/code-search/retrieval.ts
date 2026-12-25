import type { CodeSymbol, SearchHit } from './types.js'

function tokens(text: string): string[] {
  return text.replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-z\d])([A-Z])/g, '$1 $2').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
}

/** BM25 over symbol context, with an additional boost for an exact identifier. */
export function lexicalSearch(symbols: CodeSymbol[], query: string, limit = 30): SearchHit[] {
  const terms = [...new Set(tokens(query))]
  if (!terms.length || !symbols.length || limit <= 0) return []
  const documents = symbols.map(symbol => {
    const words = tokens([symbol.name, symbol.qualifiedName, symbol.path, symbol.signature, symbol.documentation, symbol.snippet].join('\n'))
    const frequencies = new Map<string, number>()
    for (const word of words) frequencies.set(word, (frequencies.get(word) ?? 0) + 1)
    return { symbol, frequencies, length: words.length }
  })
  const averageLength = documents.reduce((total, document) => total + document.length, 0) / documents.length || 1
  const queryTerms = new Set(terms)
  const documentFrequencies = new Map(terms.map(term => [term, 0]))
  for (const document of documents) {
    if (document.frequencies.size < terms.length) {
      for (const term of document.frequencies.keys()) {
        if (queryTerms.has(term)) documentFrequencies.set(term, documentFrequencies.get(term)! + 1)
      }
    } else {
      for (const term of terms) {
        if (document.frequencies.has(term)) documentFrequencies.set(term, documentFrequencies.get(term)! + 1)
      }
    }
  }
  const exact = query.trim().toLowerCase()
  return documents.map(document => {
    let score = 0
    for (const term of terms) {
      const frequency = document.frequencies.get(term) ?? 0
      if (!frequency) continue
      const count = documentFrequencies.get(term)!
      const inverseFrequency = Math.log(1 + (documents.length - count + 0.5) / (count + 0.5))
      score += inverseFrequency * frequency * 2.2 / (frequency + 1.2 * (0.25 + 0.75 * document.length / averageLength))
    }
    if (document.symbol.name.toLowerCase() === exact || document.symbol.qualifiedName.toLowerCase() === exact) score += 5
    return { symbol: document.symbol, score, lexicalScore: score }
  }).filter(hit => hit.score > 0).sort((a, b) => b.score - a.score).slice(0, limit)
}

/** Reciprocal rank fusion: the two input scores need not have the same scale. */
export function hybridSearch(lexical: SearchHit[], semantic: SearchHit[], limit = 30): SearchHit[] {
  const combined = new Map<string, SearchHit>()
  for (const [hits, source] of [[lexical, 'lexicalScore'], [semantic, 'vectorScore']] as const) {
    const seen = new Set<string>()
    let rank = 0
    for (const hit of hits) {
      const id = hit.symbol.id
      if (seen.has(id)) continue
      seen.add(id)
      rank++
      const value = combined.get(id) ?? { symbol: hit.symbol, score: 0 }
      value.score += 1 / (60 + rank)
      value[source] = hit[source] ?? hit.score
      combined.set(id, value)
    }
  }
  return [...combined.values()].sort((a, b) => b.score - a.score).slice(0, Math.max(0, limit))
}

export function embeddingText(symbol: CodeSymbol): string {
  return [`Path: ${symbol.path}`, `Language: ${symbol.language}`, `${symbol.kind}: ${symbol.qualifiedName}`,
    symbol.signature, symbol.documentation, symbol.snippet].filter(Boolean).join('\n').slice(0, 4000)
}
