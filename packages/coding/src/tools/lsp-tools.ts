import { readFileSync } from 'node:fs'
import { relative } from 'node:path'
import type { ToolContext, ToolDefinition, ToolExecution } from './registry.js'
import type { LanguageServicePool } from '../lsp/pool.js'
import type { LspServerConfig, DiagnosticSnapshot } from '../lsp/types.js'
import { combineSnapshots } from '../lsp/diagnostics.js'
import { fileUri, supportsPath, workspacePath, workspaceUriPath } from '../lsp/paths.js'
import { LSP_TOOL_MESSAGES as MSG } from '../messages/tools.js'

interface PositionInput { path: string; line: number; character: number; includeDeclaration?: boolean }
export interface LspToolOptions { servers: readonly LspServerConfig[] }
const unavailable = (reason: string): ToolExecution => ({ ok: true, output: JSON.stringify({ freshness: 'unavailable', items: [], reason, hint: 'Configure an installed LSP server in user config; use search_code or semantic_search meanwhile.' }) })
const denied = (message: string): ToolExecution => ({ ok: false, error: { code: 'denied', message } })
const invalid = (message: string): ToolExecution => ({ ok: false, error: { code: 'invalid_input', message } })
const positionSchema = {
  type: 'object', properties: { path: { type: 'string' }, line: { type: 'integer', description: '1-based source line' }, character: { type: 'integer', description: '0-based UTF-16 character' } },
  required: ['path', 'line', 'character'], additionalProperties: false,
}
function checkedPosition(input: PositionInput, path: string) {
  if (!Number.isSafeInteger(input.line) || input.line < 1 || !Number.isSafeInteger(input.character) || input.character < 0) return undefined
  const line = readFileSync(path, 'utf8').split('\n')[input.line - 1]?.replace(/\r$/, '')
  if (line === undefined || input.character > line.length) return undefined
  return { line: input.line - 1, character: input.character }
}
function locations(root: string, response: unknown, limit: number): ToolExecution {
  const items = response == null ? [] : Array.isArray(response) ? response : [response]
  const output: Array<{ path: string; range: unknown }> = []
  for (const item of items) {
    if (!item || typeof item !== 'object') return denied('Invalid LSP location response')
    const uri = item.targetUri ?? item.uri
    const range = item.targetSelectionRange ?? item.range
    try {
      const path = workspaceUriPath(root, uri)
      if (![range?.start, range?.end].every(p => Number.isSafeInteger(p?.line) && p.line >= 0 && Number.isSafeInteger(p?.character) && p.character >= 0)) return denied('Invalid LSP source range')
      if (output.length < limit) output.push({ path: relative(root, path), range })
    } catch { return denied('LSP response URI outside workspace or unavailable') }
  }
  return { ok: true, output: JSON.stringify({ locations: output, truncated: items.length > limit }) }
}
function hoverText(response: unknown): string {
  const contents = (response as { contents?: unknown } | null)?.contents
  const text = (Array.isArray(contents) ? contents : [contents]).map(value => typeof value === 'string' ? value : value && typeof value === 'object' && 'value' in value ? String(value.value) : '').join('\n')
  return text.length > 4000 ? text.slice(0, 3988) + '\n[truncated]' : text
}
export function createLspTools(pool: LanguageServicePool, options: LspToolOptions = { servers: [] }): ToolDefinition[] {
  // Freeze trusted host configs. The model supplies source coordinates only.
  const servers = structuredClone(options.servers) as LspServerConfig[]
  const navigation = (name: string, method: string, description: string): ToolDefinition => ({
    name, description, effect: 'read', concurrency: 'safe',
    inputSchema: name === 'find_references' ? { ...positionSchema, properties: { ...positionSchema.properties, includeDeclaration: { type: 'boolean' } } } : positionSchema,
    paths: input => [(input as PositionInput).path],
    async execute(raw, context) {
      const input = raw as PositionInput
      const root = context.policy.workspaceRoot
      let path: string
      try { path = workspacePath(root, input.path) } catch { return denied('LSP path outside workspace or unavailable') }
      const position = checkedPosition(input, path)
      if (!position) return invalid('Invalid source position: line is 1-based; character is 0-based UTF-16 within that line')
      const config = servers.find(server => supportsPath(server, path))
      if (!config) return unavailable('No configured LSP server for this language')
      const params = { textDocument: { uri: fileUri(path) }, position, ...(name === 'find_references' ? { context: { includeDeclaration: input.includeDeclaration ?? true } } : {}) }
      try {
        const response = context.policy.mode === 'plan' ? pool.querySnapshot(root, config, method, params) : await pool.query(root, config, method, params, context.signal)
        if (response === undefined) return unavailable('No hash-valid LSP snapshot in plan mode')
        return name === 'hover_type' ? { ok: true, output: hoverText(response) } : locations(root, response, name === 'find_references' ? 100 : 200)
      } catch (error) { return unavailable('LSP server unavailable: ' + String(error)) }
    },
  })
  const diagnostics: ToolDefinition = {
    name: 'get_diagnostics', description: MSG.diagnosticsDescription, effect: 'read', concurrency: 'safe',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, additionalProperties: false },
    paths: input => (input as { path?: string }).path ? [(input as { path: string }).path] : [],
    async execute(raw, context: ToolContext) {
      const root = context.policy.workspaceRoot
      let path = (raw as { path?: string }).path
      if (path !== undefined) { try { path = workspacePath(root, path) } catch { return denied('LSP path outside workspace or unavailable') } }
      const configs = path ? servers.filter(server => supportsPath(server, path!)).slice(0, 1) : servers
      if (!configs.length) return unavailable('No configured LSP server for this language')
      try {
        const snapshots: DiagnosticSnapshot[] = []
        for (const config of configs) snapshots.push(context.policy.mode === 'plan' ? pool.diagnosticSnapshot(root, config, path) : await pool.getDiagnostics(root, config, path, context.signal))
        const snapshot = snapshots.length === 1 ? snapshots[0] : combineSnapshots(snapshots)
        return { ok: true, output: JSON.stringify(snapshot) }
      } catch (error) { return unavailable('LSP server unavailable: ' + String(error)) }
    },
  }
  return [navigation('go_to_definition', 'textDocument/definition', MSG.definitionDescription), navigation('find_references', 'textDocument/references', MSG.referencesDescription), navigation('hover_type', 'textDocument/hover', MSG.hoverDescription), diagnostics]
}
