import { PROVIDER_MESSAGES as MSG } from '../messages/providers.js'
import { ProviderError, type ModelRequest, type ProviderState, type ToolCall } from '../contracts/model.js'

export function incompatibleHistory(): ProviderError {
  return new ProviderError('incompatible_history', MSG.incompatibleHistory, false)
}

export function rejectProviderState(request: ModelRequest): void {
  if (request.messages.some(message => message.role === 'assistant' && message.providerState !== undefined)) throw incompatibleHistory()
}

export function validateHistory(request: ModelRequest, provider: string, endpoint: string): void {
  const pending = new Map<string, string>()
  const ids = new Set<string>()
  for (const message of request.messages) {
    if (message.role === 'tool') {
      if (pending.get(message.toolCallId) !== message.toolName) throw incompatibleHistory()
      pending.delete(message.toolCallId)
      continue
    }
    if (pending.size) throw incompatibleHistory()
    if (message.role !== 'assistant') continue
    const state = message.providerState
    if (state !== undefined && (!state || state.version !== 1 || state.provider !== provider
      || state.endpoint !== endpoint || state.model !== request.model || state.text !== message.content
      || JSON.stringify(state.toolCalls) !== JSON.stringify(message.toolCalls ?? []))) throw incompatibleHistory()
    for (const call of message.toolCalls ?? []) {
      if (!call.id || !call.name || ids.has(call.id)) throw incompatibleHistory()
      ids.add(call.id)
      pending.set(call.id, call.name)
    }
  }
  if (pending.size) throw incompatibleHistory()
}

export function providerState(provider: string, endpoint: string, model: string, data: unknown, text: string, toolCalls: ToolCall[]): ProviderState {
  return structuredClone({ version: 1, provider, endpoint, model, data, text, toolCalls })
}
