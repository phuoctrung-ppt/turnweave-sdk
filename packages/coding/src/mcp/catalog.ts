import type { Client } from '@modelcontextprotocol/client'

export interface McpToolAnnotation {
  title?: string
  readOnlyHint?: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
}

export interface McpDiscoveredTool {
  name: string
  description?: string
  inputSchema: Record<string, unknown>
  annotations?: McpToolAnnotation
}

export interface McpDiscoveredResource {
  uri: string
  name?: string
  description?: string
  mimeType?: string
}

export interface McpDiscoveredPrompt {
  name: string
  description?: string
  arguments?: Array<{ name: string; description?: string; required?: boolean }>
}

export interface McpServerDiscovery {
  tools: McpDiscoveredTool[]
  resources: McpDiscoveredResource[]
  prompts: McpDiscoveredPrompt[]
}

export interface McpServerCatalogEntry {
  serverId: string
  discovery?: McpServerDiscovery
  lastDiscoveredAt?: number
}

/** Discovery metadata per server. The catalog never executes tools or grants permissions. */
export class McpCatalog {
  private readonly entries = new Map<string, McpServerCatalogEntry>()

  register(serverId: string): void {
    if (!this.entries.has(serverId)) this.entries.set(serverId, { serverId })
  }

  async discover(serverId: string, client: Client): Promise<McpServerDiscovery> {
    this.register(serverId)
    const tools = await listAll(client, 'tools')
    const resources = await listAll(client, 'resources')
    const prompts = await listAll(client, 'prompts')
    const discovery: McpServerDiscovery = {
      tools: tools.map(normalizeTool),
      resources: resources.map(normalizeResource),
      prompts: prompts.map(normalizePrompt),
    }
    const entry = this.entries.get(serverId)!
    entry.discovery = discovery
    entry.lastDiscoveredAt = Date.now()
    return discovery
  }

  setDiscovery(serverId: string, discovery: McpServerDiscovery): void {
    this.register(serverId)
    const entry = this.entries.get(serverId)!
    entry.discovery = discovery
    entry.lastDiscoveredAt = Date.now()
  }

  get(serverId: string): McpServerCatalogEntry | undefined {
    return this.entries.get(serverId)
  }

  listServers(): string[] {
    return [...this.entries.keys()]
  }

  tools(serverId: string): McpDiscoveredTool[] {
    return this.entries.get(serverId)?.discovery?.tools ?? []
  }

  resources(serverId: string): McpDiscoveredResource[] {
    return this.entries.get(serverId)?.discovery?.resources ?? []
  }

  prompts(serverId: string): McpDiscoveredPrompt[] {
    return this.entries.get(serverId)?.discovery?.prompts ?? []
  }

  allTools(): Array<{ serverId: string; tool: McpDiscoveredTool }> {
    const result: Array<{ serverId: string; tool: McpDiscoveredTool }> = []
    for (const serverId of this.listServers()) {
      for (const tool of this.tools(serverId)) result.push({ serverId, tool })
    }
    return result
  }

  clear(serverId?: string): void {
    if (serverId) this.entries.delete(serverId)
    else this.entries.clear()
  }
}

export function createMcpCatalog(): McpCatalog {
  return new McpCatalog()
}

async function listAll(client: Client, kind: 'tools' | 'resources' | 'prompts'): Promise<any[]> {
  const method = kind === 'tools' ? 'listTools' : kind === 'resources' ? 'listResources' : 'listPrompts'
  const key = kind === 'tools' ? 'tools' : kind === 'resources' ? 'resources' : 'prompts'
  const result: any[] = []
  let cursor: string | undefined
  for (;;) {
    let page: any
    try {
      page = await (client as any)[method](cursor ? { cursor } : undefined)
    } catch {
      return result
    }
    result.push(...(page?.[key] ?? []))
    cursor = page?.nextCursor
    if (!cursor) break
  }
  return result
}

function normalizeTool(raw: any): McpDiscoveredTool {
  return {
    name: String(raw?.name ?? ''),
    description: typeof raw?.description === 'string' ? raw.description : undefined,
    inputSchema: isRecord(raw?.inputSchema) ? raw.inputSchema : { type: 'object' },
    annotations: isRecord(raw?.annotations) ? (raw.annotations as McpToolAnnotation) : undefined,
  }
}

function normalizeResource(raw: any): McpDiscoveredResource {
  return {
    uri: String(raw?.uri ?? ''),
    name: typeof raw?.name === 'string' ? raw.name : undefined,
    description: typeof raw?.description === 'string' ? raw.description : undefined,
    mimeType: typeof raw?.mimeType === 'string' ? raw.mimeType : undefined,
  }
}

function normalizePrompt(raw: any): McpDiscoveredPrompt {
  return {
    name: String(raw?.name ?? ''),
    description: typeof raw?.description === 'string' ? raw.description : undefined,
    arguments: Array.isArray(raw?.arguments) ? raw.arguments : undefined,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
