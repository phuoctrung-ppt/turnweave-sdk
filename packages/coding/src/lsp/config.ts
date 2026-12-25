import type { LspServerConfig } from './types.js'
export interface LspConfig { enabled: boolean; servers: LspServerConfig[] }
export function parseLspConfig(raw: unknown): LspConfig {
  if (raw === undefined) return { enabled: false, servers: [] }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('lsp must be an object')
  const value = raw as Record<string, unknown>
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean') throw new Error('lsp.enabled must be boolean')
  if (value.servers !== undefined && !Array.isArray(value.servers)) throw new Error('lsp.servers must be an array')
  const ids = new Set<string>()
  const servers = ((value.servers ?? []) as unknown[]).map(server => {
    if (!server || typeof server !== 'object') throw new Error('lsp.servers entry must be an object')
    const s = server as Record<string, unknown>
    if (typeof s.id !== 'string' || !s.id.trim() || ids.has(s.id)) throw new Error('lsp server id must be nonempty and unique')
    if (typeof s.command !== 'string' || !s.command.trim()) throw new Error('lsp server command is required')
    if (!Array.isArray(s.args) || !s.args.every(a => typeof a === 'string')) throw new Error('lsp server args must be a string array')
    if (!Array.isArray(s.languages) || !s.languages.length || !s.languages.every(l => typeof l === 'string' && l.trim())) throw new Error('lsp server languages must be a nonempty string array')
    ids.add(s.id)
    return { id: s.id, command: s.command, args: [...s.args] as string[], languages: [...s.languages] as string[] }
  })
  return { enabled: value.enabled === true, servers }
}
export function defaultLspConfig(): LspConfig { return parseLspConfig(undefined) }
