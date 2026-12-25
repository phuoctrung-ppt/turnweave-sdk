import { runSearchWorker } from '../code-search/client.js'
import { codeSearchConfig } from '../code-search/config.js'
import type { SearchResult } from '../code-search/types.js'
import type { PolicyMode } from '../policy/engine.js'
import type { ToolDefinition } from './registry.js'

export function formatSearchResult(result: SearchResult): string {
  return [`Code search (${result.mode}; ${result.indexed ? 'saved index' : 'read-only AST scan'})`,
    ...result.warnings.map(warning => `Notice: ${warning}`),
    ...(result.hits.length ? result.hits.map(hit => {
      const symbol = hit.symbol
      return `${symbol.path}:${symbol.range.start.line + 1}-${symbol.range.end.line + 1} · ${symbol.kind} ${symbol.qualifiedName}\n${symbol.signature}\n${symbol.documentation ? `${symbol.documentation}\n` : ''}${symbol.snippet}`
    }) : ['No matching symbols. Try exact search_code for text, errors, or unsupported languages.']),
  ].join('\n\n')
}

export type SemanticSearchRunner = (root: string, options: { query: string; path?: string; limit?: number }, signal: AbortSignal, mode: PolicyMode) => Promise<SearchResult>
export function createSemanticSearchTool(run?: SemanticSearchRunner): ToolDefinition { return {
  name: 'semantic_search',
  description: 'Find code symbols by intent or identifier, returning file:line, signature and snippet. Uses AST BM25 plus optional local embeddings/reranker. Read-only; does not build/write an index. Use search_code for exact text or unsupported languages.',
  inputSchema: { type: 'object', properties: {
    query: { type: 'string', description: 'Intent or exact symbol name (1–2000 characters)' },
    path: { type: 'string', description: 'Workspace file or directory scope, default .' },
    limit: { type: 'integer', description: 'Number of results, 1–20; default 5' },
  }, required: ['query'], additionalProperties: false },
  effect: 'read',
  // Serialize expensive searches within one model batch; sessions may reuse a warm worker.
  // Other agents keep running independently.
  concurrency: 'exclusive',
  paths: input => [(input as { path?: string }).path ?? '.'],
  async execute(input, context) {
    const options = input as { query: string; path?: string; limit?: number }
    if (!options.query.trim() || options.query.length > 2000 || options.limit !== undefined && (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 20)) {
      return { ok: false, error: { code: 'invalid_input', message: 'query: 1–2000 characters; limit: integer 1–20' } }
    }
    try {
      const result = run ? await run(context.policy.workspaceRoot, options, context.signal, context.policy.mode)
        : await runSearchWorker({ operation: 'search', config: codeSearchConfig(context.policy.workspaceRoot), options }, context.signal)
      return { ok: true, output: formatSearchResult(result) }
    } catch (error) {
      return { ok: false, error: { code: context.signal.aborted ? 'cancelled' : 'execution_failed', message: (error as Error).message } }
    }
  },
} }

export const semanticSearchTool = createSemanticSearchTool()
