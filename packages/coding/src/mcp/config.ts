import { existsSync, readFileSync } from 'node:fs'
import { userConfigDir } from '../config/settings.js'
import { join, resolve } from 'node:path'
import type { McpServerConfig } from './connections.js'

interface RawMcpServer {
  command?: string
  args?: string[]
  cwd?: string
  env?: Record<string, string>
  url?: string
  headers?: Record<string, string>
  timeoutMs?: number
}

function readJson(path: string): any {
  try {
    if (!existsSync(path)) return null
    return JSON.parse(readFileSync(path, 'utf-8'))
  } catch {
    return null
  }
}

function normalize(id: string, raw: RawMcpServer): McpServerConfig | null {
  if (raw.command) {
    const envRefs: Record<string, string> = {}
    const env: Record<string, string> = {}
    for (const [k, v] of Object.entries(raw.env ?? {})) {
      const match = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(String(v))
      if (match) envRefs[k] = match[1]
      else env[k] = String(v)
    }
    return { id, transport: 'stdio', command: raw.command, args: raw.args, cwd: raw.cwd,
      envRefs: Object.keys(envRefs).length ? envRefs : undefined,
      env: Object.keys(env).length ? env : undefined,
      timeoutMs: raw.timeoutMs }
  }
  if (raw.url) {
    return { id, transport: 'http', url: raw.url, timeoutMs: raw.timeoutMs }
  }
  return null
}

/** Load MCP server configs from .mcp.json (project) and user config, Claude Code style. */
export function loadMcpServerConfigs(workspaceRoot: string): McpServerConfig[] {
  const paths = [
    resolve(workspaceRoot, '.mcp.json'),
    join(userConfigDir(), 'mcp.json'),
  ]
  const result: McpServerConfig[] = []
  const seen = new Set<string>()
  for (const path of paths) {
    const json = readJson(path)
    const servers = json?.mcpServers ?? json?.servers ?? {}
    for (const [id, raw] of Object.entries(servers ?? {})) {
      const config = normalize(id, raw as RawMcpServer)
      if (config && !seen.has(config.id)) {
        seen.add(config.id)
        result.push(config)
      }
    }
  }
  return result
}
