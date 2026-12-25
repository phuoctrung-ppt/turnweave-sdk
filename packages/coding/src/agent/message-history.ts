import type { ModelMessage } from '../contracts/model.js'

/**
 * Index of the latest user goal. `retrievalQuery: ''` marks runtime reports,
 * phase prompts and continuations, which never replace the user's task.
 */
export function goalIndex(history: readonly ModelMessage[]): number {
  for (let i = history.length - 1; i >= 0; i--) {
    const message = history[i]
    if (message.role === 'user' && (message.retrievalQuery ?? message.content).trim()) return i
  }
  return -1
}

/**
 * The conversation sent to the provider. The system prompt is always first and
 * owned by the runtime. Messages are never mutated once appended: every change
 * creates a new object, so checkpoints can detect unchanged history by identity.
 */
export class MessageHistory {
  private messages: ModelMessage[]

  constructor(system: string) {
    this.messages = [{ role: 'system', content: system }]
  }

  all(): readonly ModelMessage[] {
    return this.messages
  }

  /** History without the system prompt; what sessions persist. */
  body(): ModelMessage[] {
    return this.messages.slice(1)
  }

  append(message: ModelMessage): void {
    this.messages.push(message)
  }

  setSystem(content: string): void {
    this.messages[0] = { role: 'system', content }
  }

  replaceBody(messages: readonly ModelMessage[]): void {
    // Copy instead of spreading into push(): long histories exceed the argument limit.
    const next: ModelMessage[] = [this.messages[0]]
    for (const message of messages) next.push(message)
    this.messages = next
  }

  /**
   * Make an internal draft part of the user-visible transcript. Internal messages
   * are already sent to the model (see requestMessages); only the flag changes.
   */
  publish(index: number): void {
    const { internal: _internal, ...published } = this.messages[index]
    this.messages[index] = published as ModelMessage
  }

  dropTrailing(removable: (message: ModelMessage) => boolean): void {
    while (this.messages.length > 1 && removable(this.messages.at(-1)!)) this.messages.pop()
  }

  latestGoal(): string {
    const message = this.messages[goalIndex(this.messages)]
    return message?.role === 'user' ? message.retrievalQuery ?? message.content : ''
  }

  hasUnpairedToolCalls(): boolean {
    const pending = new Set<string>()
    for (const message of this.messages) {
      if (message.role === 'assistant') for (const call of message.toolCalls ?? []) pending.add(call.id)
      if (message.role === 'tool') pending.delete(message.toolCallId)
    }
    return pending.size > 0
  }

  assertPairedToolHistory(): void {
    if (this.hasUnpairedToolCalls()) throw new Error('Unpaired tool history')
  }
}
