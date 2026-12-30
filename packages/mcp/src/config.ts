import { isAbsolute } from 'node:path'

export type Server = { command: string; args: string[] }
export type Servers = Map<string, Server>
export function parseServers(raw: string): Servers {
  let data
  try {
    data = JSON.parse(raw).mcpServers
  } catch {
    throw Error('Invalid mcp.json')
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('Expected mcpServers in mcp.json')
  const servers: Servers = new Map()
  for (const [name, item] of Object.entries(data)) {
    const { command, args = [] } = (item ?? {}) as Partial<Server>
    if (
      !/^[\w-]+$/.test(name) ||
      typeof command !== 'string' ||
      !isAbsolute(command) ||
      !Array.isArray(args) ||
      args.some(a => typeof a !== 'string')
    )
      throw Error('Expected named MCP servers with absolute command paths and string args')
    servers.set(name, { command, args })
  }
  return servers
}
