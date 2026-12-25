import { ConfigError } from '../config/schema.ts'
import { TOOL_MESSAGES as MSG } from '../messages/tools.ts'
import { assertSupportedSchema } from './schema.ts'
import type { ClientTool, Tool, ToolOverride } from './tool.ts'

export type ToolConfigErrorCode = 'invalid_tool' | 'duplicate_tool' | 'unknown_tool' | 'invalid_schema'

/** The tools or overrides that a gateway was given cannot work. */
export class ToolConfigError extends ConfigError {
  constructor(
    readonly code: ToolConfigErrorCode,
    readonly tool: string,
    message: string,
  ) {
    super(message)
    this.name = 'ToolConfigError'
  }
}

/** Copies the tools, so that neither an override nor a later change of the host reaches a tool that others share. */
export function createRegistry<C>(
  tools: readonly (Tool<C> | ClientTool)[],
  overrides: Readonly<Record<string, ToolOverride<C>>>,
  authorized: boolean,
): ReadonlyMap<string, Tool<C> | ClientTool> {
  const registry = new Map<string, Tool<C> | ClientTool>()
  for (const tool of tools) {
    if (typeof tool.name !== 'string' || !tool.name) throw new ToolConfigError('invalid_tool', '', MSG.missingName)
    if (registry.has(tool.name)) throw new ToolConfigError('duplicate_tool', tool.name, MSG.duplicate(tool.name))
    registry.set(tool.name, 'execute' in tool ? { ...tool, execute: bound(tool as Tool<C>) } : { ...tool })
  }
  for (const [name, override] of Object.entries(overrides)) {
    const tool = registry.get(name)
    if (!tool) throw new ToolConfigError('unknown_tool', name, MSG.unknownOverride(name))
    const execute = override.execute ? bound(override) : tool.execute
    registry.set(name, {
      name,
      description: override.description ?? tool.description,
      inputSchema: override.inputSchema ?? tool.inputSchema,
      effect: override.effect ?? tool.effect,
      ...((override.execute || 'execute' in tool) && { execute }),
    } as Tool<C>)
  }
  for (const [name, tool] of registry) {
    if (tool.effect !== 'read' && tool.effect !== 'write') throw new ToolConfigError('invalid_tool', name, MSG.unknownEffect(name))
    if (tool.effect === 'write' && !authorized) throw new ToolConfigError('invalid_tool', name, MSG.writeNeedsAuthorize(name))
    if ('execute' in tool && typeof tool.execute !== 'function') throw new ToolConfigError('invalid_tool', name, MSG.noFunction(name))
    try {
      assertSupportedSchema(tool.inputSchema)
    } catch (error) {
      throw new ToolConfigError('invalid_schema', name, MSG.invalidSchema(name, (error as Error).message))
    }
    tool.inputSchema = structuredClone(tool.inputSchema)
  }
  return registry
}

function bound<C>(owner: Pick<ToolOverride<C>, 'execute'>): Tool<C>['execute'] {
  // Something else than a function is reported with the name of the tool.
  return typeof owner.execute === 'function' ? owner.execute.bind(owner) : (owner.execute as never)
}
