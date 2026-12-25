import { MCP_MESSAGES as MSG } from '../messages/mcp.js'
import { IMAGE_MESSAGES as IMAGES } from '../messages/images.js'
import { IMAGE_LIMITS } from '../images/format.js'
import { ImageError, type ImageStore } from '../images/store.js'
import type { ImageRef } from '../contracts/model.js'
import type { Client } from '@modelcontextprotocol/client'
import { McpConnectionManager, type McpServerConfig } from './connections.js'
import { McpCatalog, createMcpCatalog, type McpDiscoveredResource, type McpDiscoveredPrompt } from './catalog.js'
import type { ToolRegistry, ToolDefinition, ToolExecution } from '../tools/registry.js'
import type { PolicyEngine } from '../policy/engine.js'
import type { ToolContext } from '../tools/registry.js'

export interface McpBridgeOptions {
  manager?: McpConnectionManager
  catalog?: McpCatalog
  registry?: ToolRegistry
  /** Optional policy factory check; annotations never grant permission on their own. */
  policy?: PolicyEngine
}

export interface McpSource {
  kind: 'mcp-tool' | 'mcp-resource' | 'mcp-prompt'
  serverId: string
  name?: string
  uri?: string
}

export interface McpBridgeStatus {
  serverId: string
  state: string
  capabilities?: unknown
  toolCount: number
  resourceCount: number
  promptCount: number
  error?: { code: string; message: string }
}

/** Bridges MCP servers into the policy-controlled tool registry. */
export class McpBridge {
  private readonly manager: McpConnectionManager | undefined
  private readonly catalog: McpCatalog
  private readonly registry: ToolRegistry | undefined
  private readonly clients = new Map<string, Client>()
  private readonly registeredTools = new Map<string, string[]>()
  private samplingSupported = false

  constructor(options: McpBridgeOptions = {}) {
    this.manager = options.manager
    this.catalog = options.catalog ?? createMcpCatalog()
    this.registry = options.registry
  }

  getCatalog(): McpCatalog {
    return this.catalog
  }

  /** Sampling is never enabled: client capabilities stay empty. */
  supportsSampling(): boolean {
    return this.samplingSupported
  }

  async connect(config: McpServerConfig): Promise<Client> {
    if (!this.manager) throw new Error('McpBridge requires a McpConnectionManager to connect')
    const client = await this.manager.connect(config)
    await this.registerServer(config.id, client)
    return client
  }

  async registerServer(serverId: string, client: Client): Promise<void> {
    this.unregisterServer(serverId)
    this.clients.set(serverId, client)
    this.catalog.register(serverId)
    const discovery = await this.catalog.discover(serverId, client)
    const names: string[] = []
    for (const tool of discovery.tools) {
      const registeredName = this.registerTool(serverId, tool)
      if (registeredName) names.push(registeredName)
    }
    this.registeredTools.set(serverId, names)
  }

  unregisterServer(serverId: string): void {
    const names = this.registeredTools.get(serverId) ?? []
    for (const name of names) this.registry?.unregister(name)
    this.clients.delete(serverId)
    this.catalog.clear(serverId)
    this.registeredTools.delete(serverId)
  }

  private registerTool(serverId: string, tool: { name: string; description?: string; inputSchema: Record<string, unknown>; annotations?: any }): string | undefined {
    if (!this.registry) return undefined
    const name = namespacedToolName(serverId, tool.name)
    const effect = effectFromAnnotations(tool.annotations)
    // A read-only hint may not skip approval, but it keeps the call from invalidating check evidence.
    const declaredReadOnly = tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint !== true
    const definition: ToolDefinition = {
      name,
      description: tool.description ?? `MCP tool ${tool.name} from ${serverId}`,
      inputSchema: sanitizeSchema(tool.inputSchema),
      effect,
      concurrency: 'exclusive',
      // Server schemas can be large; the model sees one line until it loads the tool.
      deferred: true,
      ...(declaredReadOnly ? {} : { mutation: 'workspace' as const, mutationSource: 'mcp' as const }),
      execute: async (input, context) => this.executeTool(serverId, tool.name, input, context),
    }
    try {
      this.registry.register(definition)
    } catch {
      return undefined
    }
    return name
  }

  private async executeTool(serverId: string, toolName: string, input: unknown, context: ToolContext): Promise<ToolExecution> {
    const client = this.clients.get(serverId)
    if (!client) return { ok: false, error: { code: 'execution_failed', message: MSG.notConnected(serverId) } }
    try {
      const result: any = await client.callTool({ name: toolName, arguments: (input ?? {}) as Record<string, unknown> }, { signal: context.signal })
      const ok = result?.isError !== true
      const { text, images } = formatToolResult(result, `${serverId} ${toolName}`, ok ? context.imageStore : undefined)
      return (ok ? { ok: true, output: text, ...(images.length && { images }) } : { ok: false, error: { code: 'execution_failed', message: text || MSG.toolFailed } }) as ToolExecution
    } catch (err) {
      return { ok: false, error: { code: 'execution_failed', message: String(err) } }
    }
  }

  // Resources
  async listResources(serverId: string): Promise<McpDiscoveredResource[]> {
    return this.catalog.resources(serverId)
  }

  async readResource(serverId: string, uri: string): Promise<{ contents: unknown[]; source: McpSource }> {
    const client = this.clients.get(serverId)
    if (!client) throw new Error(MSG.notConnected(serverId))
    const result: any = await client.readResource({ uri })
    return { contents: result?.contents ?? [], source: { kind: 'mcp-resource', serverId, uri } }
  }

  // Prompts
  async listPrompts(serverId: string) {
    return this.catalog.prompts(serverId)
  }

  async getPrompt(serverId: string, name: string, args?: Record<string, string>): Promise<{ messages: unknown[]; source: McpSource }> {
    const client = this.clients.get(serverId)
    if (!client) throw new Error(MSG.notConnected(serverId))
    const result: any = await client.getPrompt({ name, arguments: args })
    return { messages: result?.messages ?? [], source: { kind: 'mcp-prompt', serverId, name } }
  }

  status(serverId?: string): McpBridgeStatus[] {
    const ids = serverId ? [serverId] : this.catalog.listServers()
    return ids.map(id => {
      const managerStatus = this.manager?.status(id)
      return {
        serverId: id,
        state: managerStatus?.state ?? (this.clients.has(id) ? 'connected' : 'unknown'),
        capabilities: managerStatus?.capabilities,
        toolCount: this.catalog.tools(id).length,
        resourceCount: this.catalog.resources(id).length,
        promptCount: this.catalog.prompts(id).length,
        error: managerStatus?.error,
      }
    })
  }

  registeredToolNames(serverId?: string): string[] {
    if (serverId) return [...(this.registeredTools.get(serverId) ?? [])]
    return [...this.registeredTools.values()].flat()
  }
}

export function createMcpBridge(options: McpBridgeOptions = {}): McpBridge {
  return new McpBridge(options)
}

export function namespacedToolName(serverId: string, toolName: string): string {
  return `mcp__${serverId}__${toolName}`
}

/** Annotations come from the server and can only make a tool stricter, never exempt it from approval. */
export function effectFromAnnotations(annotations: any): 'write' | 'external' {
  if (annotations?.destructiveHint === true) return 'write'
  // Everything else, including a self-declared read-only tool, is external: policy asks in normal mode and blocks in plan mode.
  return 'external'
}

const SUPPORTED_SCHEMA_KEYS = new Set(['type', 'properties', 'required', 'enum', 'items', 'additionalProperties', 'description', 'title', 'default'])

function sanitizeSchema(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return { type: 'object' }
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
    if (!SUPPORTED_SCHEMA_KEYS.has(key)) continue
    if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
      const props: Record<string, unknown> = {}
      for (const [name, child] of Object.entries(value as Record<string, unknown>)) {
        props[name] = sanitizeSchema(child)
      }
      result.properties = props
    } else if (key === 'items') {
      result.items = sanitizeSchema(value)
    } else {
      result[key] = value
    }
  }
  if (!result.type) result.type = 'object'
  return result
}

/** Binary content never reaches the text: the model cannot read base64, and it would fill the context. */
function formatToolResult(result: any, name: string, store: ImageStore | undefined): { text: string; images: ImageRef[] } {
  const content = Array.isArray(result?.content) ? result.content : []
  const parts: string[] = []
  const images: ImageRef[] = []
  for (const item of content) {
    if (item?.type === 'text' && typeof item.text === 'string') parts.push(item.text)
    else if (item?.type === 'image' && store && images.length < IMAGE_LIMITS.count) {
      try {
        const image = store.put(Buffer.from(String(item.data), 'base64'), `${name} ${images.length + 1}`)
        images.push(image)
        parts.push(`[image ${IMAGES.describe(image)}]`)
      } catch (error) {
        if (!(error instanceof ImageError)) throw error
        parts.push(`[${error.message}]`)
      }
    } else if (item?.type === 'image' || item?.type === 'audio') parts.push(IMAGES.contentNotShown(String(item.mimeType ?? item.type)))
    else if (item?.type === 'resource' && item.resource?.blob !== undefined) parts.push(IMAGES.contentNotShown(String(item.resource.mimeType ?? 'binary'), String(item.resource.uri)))
    else parts.push(JSON.stringify(item))
  }
  if (result?.structuredContent !== undefined) parts.push(JSON.stringify(result.structuredContent))
  return { text: parts.join('\n'), images }
}
