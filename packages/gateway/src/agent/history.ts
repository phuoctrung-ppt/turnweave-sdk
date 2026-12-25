import type { ModelMessage } from '../contracts/model.js'
import { AGENT_MESSAGES as MSG } from '../messages/agent.js'

/** Refuses a history that a provider would reject or misread, or that asks nothing. */
export function assertHistory(messages: readonly ModelMessage[]): void {
  assertPairs(messages)
  const last = messages.at(-1)
  if (last?.role !== 'user' && last?.role !== 'tool') throw new TypeError(MSG.nothingToAnswer)
}

/** Every call needs its result, right after it. */
export function assertPairs(messages: readonly ModelMessage[]): void {
  const [id] = openCalls(messages)
  if (id !== undefined) throw new TypeError(MSG.callWithoutResult(id))
}

/** The calls at the end that have no result yet. Refuses one that is missing further up. */
export function openCalls(messages: readonly ModelMessage[]): Set<string> {
  let open = new Set<string>()
  for (const message of messages) {
    if (message.role === 'tool') {
      if (!open.delete(message.toolCallId)) throw new TypeError(MSG.resultWithoutCall(message.toolCallId))
      continue
    }
    if (open.size) throw new TypeError(MSG.callWithoutResult([...open][0]))
    // A client that may send messages must not be able to add instructions.
    if (message.role === 'system') throw new TypeError(MSG.systemMessage)
    if (message.role === 'assistant') open = new Set(message.toolCalls?.map(call => call.id))
  }
  return open
}
