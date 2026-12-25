import { ProviderError, type ToolCall } from '../contracts/model.js'
import { AGENT_MESSAGES } from '../messages/agent.js'

export interface PendingToolCall {
  id: string
  name: string
  argumentsText: string
}

/**
 * Malformed arguments are the model's mistake, not a stream failure: the call is
 * kept with empty arguments and paired with an error result so the model can
 * resend it. A call without a name cannot be paired meaningfully and fails.
 */
export function toToolCall(pending: PendingToolCall): { call: ToolCall; invalid?: string } {
  if (!pending.name) throw new ProviderError('invalid_stream', AGENT_MESSAGES.invalidToolCall(pending.id), false)
  let parsed: unknown
  try {
    parsed = pending.argumentsText.trim() ? JSON.parse(pending.argumentsText) : {}
  } catch {
    parsed = undefined
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { call: { id: pending.id, name: pending.name, arguments: {} }, invalid: AGENT_MESSAGES.invalidToolArguments(pending.name) }
  }
  return { call: { id: pending.id, name: pending.name, arguments: parsed as Record<string, unknown> } }
}

export function appendToolDelta(pendingCalls: Map<string, PendingToolCall>,
  event: Extract<import('../contracts/model.js').ModelEvent, {type: 'tool-call-delta'}>) {
  const pending = pendingCalls.get(event.id) ?? { id: event.id, name: '', argumentsText: '' }
  pending.name = event.name ?? pending.name
  pending.argumentsText += event.argumentsDelta ?? ''
  pendingCalls.set(event.id, pending)
}
