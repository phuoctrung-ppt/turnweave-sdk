import { ConfigError } from '../config/schema.js'
import { TOOL_MESSAGES as MSG } from '../messages/tools.js'
import { assertSupportedSchema } from './schema.js'
import type { ReadTool, ToolOverride } from './tool.js'

export type ToolConfigErrorCode = 'invalid_tool' | 'duplicate_tool' | 'unknown_tool' | 'invalid_schema'

/** The tools or overrides that a gateway was given cannot work. */
export class ToolConfigError extends ConfigError {
  constructor(readonly code: ToolConfigErrorCode, readonly tool: string, message: string) {
    super(message)
    this.name = 'ToolConfigError'
  }
}

/** Copies the tools, so that neither an override nor a later change of the host reaches a tool that others share. */
export function createRegistry<C>(tools: readonly ReadTool<C>[], overrides: Readonly<Record<string, ToolOverride<C>>>): ReadonlyMap<string, ReadTool<C>> {
  const registry = new Map<string, ReadTool<C>>()
  for (const tool of tools) {
    if (typeof tool.name !== 'string' || !tool.name) throw new ToolConfigError('invalid_tool', '', MSG.missingName)
    if (registry.has(tool.name)) throw new ToolConfigError('duplicate_tool', tool.name, MSG.duplicate(tool.name))
    registry.set(tool.name, { ...tool, execute: bound(tool) })
  }
  for (const [name, override] of Object.entries(overrides)) {
    const tool = registry.get(name)
    if (!tool) throw new ToolConfigError('unknown_tool', name, MSG.unknownOverride(name))
    registry.set(name, {
      name,
      description: override.description ?? tool.description,
      inputSchema: override.inputSchema ?? tool.inputSchema,
      effect: override.effect ?? tool.effect,
      execute: override.execute ? bound(override) : tool.execute,
    })
  }
  for (const [name, tool] of registry) {
    if (tool.effect !== 'read') throw new ToolConfigError('invalid_tool', name, MSG.notReadOnly(name))
    if (typeof tool.execute !== 'function') throw new ToolConfigError('invalid_tool', name, MSG.noFunction(name))
    try { assertSupportedSchema(tool.inputSchema) } catch (error) {
      throw new ToolConfigError('invalid_schema', name, MSG.invalidSchema(name, (error as Error).message))
    }
    tool.inputSchema = structuredClone(tool.inputSchema)
  }
  return registry
}

function bound<C>(owner: Pick<ToolOverride<C>, 'execute'>): ReadTool<C>['execute'] {
  // Something else than a function is reported with the name of the tool.
  return typeof owner.execute === 'function' ? owner.execute.bind(owner) : owner.execute as never
}
