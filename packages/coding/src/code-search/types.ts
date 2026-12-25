/** UTF-16, zero-based coordinates, compatible with LSP Position/Range. */
export interface SourcePosition { line: number; character: number }
export interface SourceRange { start: SourcePosition; end: SourcePosition }
export type SymbolKind = 'function' | 'class' | 'interface' | 'method' | 'type' | 'enum'
export interface CodeSymbol {
  id: string
  path: string
  language: string
  name: string
  qualifiedName: string
  kind: SymbolKind
  range: SourceRange
  selectionRange: SourceRange
  signature: string
  documentation: string
  snippet: string
  contentHash: string
}
/** Shared symbol boundary for a future LSP-backed provider. No server is started here. */
export interface SymbolProvider {
  symbols(path: string, source: string): Promise<CodeSymbol[]>
}
export interface EmbeddingIdentity { endpoint: string; model: string; digest: string }
export interface EmbeddingProvider {
  identity(signal: AbortSignal): Promise<EmbeddingIdentity>
  embed(texts: string[], signal: AbortSignal, purpose?: 'query' | 'document'): Promise<number[][]>
}
export interface SearchHit { symbol: CodeSymbol; score: number; lexicalScore?: number; vectorScore?: number; rerankScore?: number }
export interface Reranker { rerank(query: string, hits: SearchHit[], signal: AbortSignal): Promise<SearchHit[]> }
export interface SearchOptions { query: string; path?: string; limit?: number }
export interface SearchResult { mode: 'lexical' | 'hybrid' | 'reranked'; hits: SearchHit[]; warnings: string[]; indexed: boolean }
export interface CodeSearchConfig {
  workspaceRoot: string
  cacheRoot: string
  ignore: string[]
  embedding?: { backend?: 'ollama'; endpoint: string; model: string } | { backend: 'embedded'; modelRoot: string; allowDownload: boolean }
  rerankEndpoint?: string
}
export interface IndexOptions { embeddings?: boolean; ifUnchanged?: boolean; signal: AbortSignal }
export interface IndexedFile { hash: string; symbols: CodeSymbol[] }
export interface IndexManifest {
  version: 1
  workspaceRoot: string
  generation: string
  createdAt: string
  files: Record<string, IndexedFile>
  skipped: number
  embedding?: { identity: EmbeddingIdentity; dimensions: number }
}
export interface IndexStatus { indexed: boolean; workspaceRoot: string; generation?: string; files: number; symbols: number; skipped: number; embedding?: IndexManifest['embedding']; warnings: string[] }
