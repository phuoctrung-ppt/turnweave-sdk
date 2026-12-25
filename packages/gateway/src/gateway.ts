import type { ModelMessage, ModelToolSpec, ModelUsage, ProviderAdapter, ProviderState, ToolCall } from './contracts/model.js'
import { appendToolDelta, toToolCall, type PendingToolCall } from './agent/tool-call.js'
import { validateInput, assertSupportedSchema } from './tools/schema.js'

/** Only register trusted, read-only handlers. Authorization is enforced by the application. */
export interface ReadTool<C> extends ModelToolSpec {
  effect: 'read'
  execute(input: Record<string, unknown>, ctx: C, signal: AbortSignal): Promise<string>
}

export type GatewayEvent =
  | { type: 'text-delta'; text: string }
  | { type: 'tool-call' | 'tool-result'; id: string; name: string }
  | { type: 'usage'; usage: ModelUsage }
  | { type: 'done' }

export interface GatewayOptions<C> {
  model: string
  provider: ProviderAdapter
  tools?: readonly ReadTool<C>[]
  maxRounds?: number
}

export function createGateway<C = undefined>({ model, provider, tools = [], maxRounds = 5 }: GatewayOptions<C>) {
  if (!Number.isSafeInteger(maxRounds) || maxRounds < 1) throw new Error('Invalid maxRounds')
  const registry = new Map<string, ReadTool<C>>()
  for (const tool of tools) {
    if (!tool.name || registry.has(tool.name)) throw new Error('Missing or duplicate tool name')
    if (tool.effect !== 'read' || typeof tool.execute !== 'function') throw new Error('Expected a read-only tool')
    assertSupportedSchema(tool.inputSchema)
    registry.set(tool.name, { ...tool, inputSchema: structuredClone(tool.inputSchema), execute: tool.execute.bind(tool) })
  }

  async function* stream(input: string, ctx: C, signal = new AbortController().signal): AsyncGenerator<GatewayEvent> {
    const messages: ModelMessage[] = [{ role: 'user', content: input }]
    const specs = [...registry.values()].map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))
    const seen = new Set<string>()
    for (let round = 0; round < maxRounds; round++) {
      signal.throwIfAborted()
      const pending = new Map<string, PendingToolCall>()
      let text = ''
      let ended = false
      let providerState: ProviderState | undefined
      for await (const e of provider.stream({ model, messages: [...messages], tools: specs }, signal)) {
        signal.throwIfAborted()
        if (ended) throw new Error('Event after end')
        switch (e.type) {
          case 'text-delta': text += e.text; yield e; break
          case 'usage': yield e; break
          case 'tool-call-delta': appendToolDelta(pending, e); break
          case 'end':
            if (e.truncated) throw new Error('Truncated provider stream')
            ended = true
            providerState = e.providerState
        }
      }
      signal.throwIfAborted()
      if (!ended) throw new Error('Incomplete provider stream')
      if (!pending.size) { yield { type: 'done' }; return }
      if (round + 1 === maxRounds) throw new Error('Round limit reached')
      const calls: ToolCall[] = []
      // Reject an invalid batch before calling even its first handler.
      for (const part of pending.values()) {
        const { call, invalid } = toToolCall(part)
        if (!call.id || seen.has(call.id)) throw new Error('Invalid or repeated call ID')
        seen.add(call.id)
        const tool = registry.get(call.name)
        if (!tool) throw new Error('Unknown tool')
        if (invalid || validateInput(tool.inputSchema, call.arguments).length) throw new Error('Invalid tool input')
        calls.push(call)
      }
      messages.push({ role: 'assistant', content: text, toolCalls: calls, providerState })
      for (const call of calls) {
        const tool = registry.get(call.name)!
        yield { type: 'tool-call', id: call.id, name: call.name }
        signal.throwIfAborted()
        const content = await tool.execute(structuredClone(call.arguments), ctx, signal)
        signal.throwIfAborted()
        if (typeof content !== 'string') throw new Error('Expected a string tool result')
        messages.push({ role: 'tool', toolCallId: call.id, toolName: call.name, content })
        yield { type: 'tool-result', id: call.id, name: call.name }
      }
    }
  }
  return { stream }
}
