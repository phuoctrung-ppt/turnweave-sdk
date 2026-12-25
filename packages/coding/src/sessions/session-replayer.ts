import type { ModelMessage, ModelUsage } from '../contracts/model.js'
import type { JournalEvent } from './journal.js'
import { SESSION_MESSAGES as MSG } from '../messages/sessions.js'
import type { SessionState } from './store.js'

const INTERRUPTED_RESULT = MSG.unknownResult

export function replaySession(
  sessionId: string,
  events: JournalEvent[],
  truncatedTail: boolean,
): SessionState {
  const messages: ModelMessage[] = []
  const usage: ModelUsage = { inputTokens: undefined, outputTokens: undefined }
  const started = new Map<string, { callId: string; toolName: string }>()
  const childLoops: SessionState['childLoops'] = {}
  const childSettlements: SessionState['childSettlements'] = {}
  let activeLoop: SessionState['activeLoop']
  let status: SessionState['status'] = 'new'
  let name: string | undefined
  let tags: string[] | undefined

  for (const event of events) {
    switch (event.type) {
      case 'child-settlement':
        childSettlements[event.childId] = event
        break
      case 'child-loop-checkpoint':
        childLoops[event.childId] = event
        break
      case 'loop-checkpoint':
        // Overwrite rather than splice-spread: a long history can exceed the argument limit.
        messages.length = Math.min(event.base ?? 0, messages.length)
        for (const message of event.messages) messages.push(message)
        activeLoop = event.snapshot
        started.clear()
        break
      case 'session-start':
        status = 'active'
        break
      case 'session-end':
        status = 'ended'
        break
      case 'message':
        messages.push(event.message)
        break
      case 'usage':
        usage.inputTokens = add(usage.inputTokens, event.usage.inputTokens)
        usage.outputTokens = add(usage.outputTokens, event.usage.outputTokens)
        if (event.usage.cacheReadInputTokens !== undefined) {
          usage.cacheReadInputTokens = add(usage.cacheReadInputTokens, event.usage.cacheReadInputTokens)
        }
        if (event.usage.cacheWriteInputTokens !== undefined) {
          usage.cacheWriteInputTokens = add(usage.cacheWriteInputTokens, event.usage.cacheWriteInputTokens)
        }
        break
      case 'tool-started':
        started.set(event.callId, { callId: event.callId, toolName: event.toolName })
        break
      case 'tool-finished':
        started.delete(event.callId)
        messages.push({ role: 'tool', toolCallId: event.callId, toolName: event.toolName, content: event.content, toolSuccess: event.success })
        break
      case 'session-name':
        name = event.name
        break
      case 'session-tags':
        tags = event.tags
        break
      case 'session-meta':
        if (event.name !== undefined) name = event.name
        if (event.tags !== undefined) tags = event.tags
        break
    }
  }

  for (const message of messages) {
    if (message.role === 'assistant') for (const call of message.toolCalls ?? []) started.set(call.id, { callId: call.id, toolName: call.name })
    if (message.role === 'tool') started.delete(message.toolCallId)
  }
  const interruptedTools = [...started.values()]
  if (activeLoop && interruptedTools.length) activeLoop = { ...activeLoop, interrupted: true, retryable: false }
  for (const tool of interruptedTools) {
    messages.push({ role: 'tool', toolCallId: tool.callId, toolName: tool.toolName, content: INTERRUPTED_RESULT, toolSuccess: false, toolCompletionUnknown: true })
  }

  return { sessionId, status, childLoops, childSettlements, activeLoop, messages, usage, interruptedTools, truncatedTail, name, tags }
}

function add(total: number | undefined, value: number | undefined): number | undefined {
  if (value === undefined) return total
  return (total ?? 0) + value
}
