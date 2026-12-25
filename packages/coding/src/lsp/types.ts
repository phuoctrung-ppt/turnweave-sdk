import type { SourcePosition, SourceRange } from '../code-search/types.js'

export interface LspServerConfig {
  id: string
  command: string
  args: string[]
  languages: string[]
}

export interface MutationNotice {
  workspaceRoot: string
  paths?: string[]
  source: 'file' | 'shell' | 'mcp'
}

export interface Diagnostic {
  path: string
  range: SourceRange
  severity: number
  message: string
}

export type DiagnosticFreshness = 'fresh' | 'observed' | 'stale' | 'unavailable'

export interface DiagnosticSnapshot {
  freshness: DiagnosticFreshness
  sourceHash?: string
  version?: number
  items: Diagnostic[]
  truncated?: boolean
}

export type { SourcePosition, SourceRange }
