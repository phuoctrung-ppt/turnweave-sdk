import type { Gateway, GatewayEvent, RunInput } from '../gateway.js'
import type { Decision, RunState } from './run-state.js'
import type { ModelMessage, ModelUsage } from '../contracts/model.js'
import { addUsage } from './usage.js'

/** Usage updates within one round are snapshots. Repeated tool calls do not start extra billed rounds. */
export class RoundUsage {
  private current: ModelUsage = {}
  private previous?: ModelUsage
  constructor(previous?: ModelUsage) {
    if (previous && Object.keys(previous).length) this.previous = { ...previous }
  }
  get round() {
    return { ...this.current }
  }
  get total() {
    return Object.keys(this.current).length ? addUsage(this.previous, this.current) : { ...this.previous }
  }
  observe(snapshot: ModelUsage) {
    this.current = { ...this.current, ...snapshot }
    return this.total
  }
  nextRound() {
    if (Object.keys(this.current).length) {
      this.previous = this.total
      this.current = {}
    }
  }
}

/** Hosts own durable storage and all decisions. Client tools remain suspended for the caller. */
export async function* streamContinuations<C>(
  gateway: Pick<Gateway<C>, 'stream'>,
  input: { messages: ModelMessage[]; context: C; signal: AbortSignal; state?: RunState },
  decide: (state: RunState, restored: boolean) => Promise<Decision[]> | Decision[],
): AsyncGenerator<GatewayEvent> {
  const { messages, context, signal } = input
  let state = input.state
  let restored = !!state
  while (true) {
    signal.throwIfAborted()
    let request: RunInput<C>
    if (state) {
      const decisions = await decide(state, restored)
      if (!decisions?.length) throw Error('A resumed run needs decisions')
      request = { state, decisions, context, signal }
    } else request = { messages, context, signal }
    state = undefined
    restored = false
    for await (const event of gateway.stream(request)) {
      if (event.type === 'suspended' && event.pending.length && event.pending.every((p) => p.reason === 'approval')) {
        state = event.state
        break
      }
      yield event
    }
    if (!state) return
  }
}

/** Run one independent assignment with an explicit host context, never inheriting chat history. */
export async function runSubagent<C>(
  gateway: Pick<Gateway<C>, 'stream'>,
  task: string,
  context: C,
  signal: AbortSignal,
  progress: (text: string) => void,
  limit = 63000,
  onInterrupted?: (reported: ModelUsage) => void,
) {
  let text = ''
  const counts = new RoundUsage()
  let completed = false
  try {
    for await (const event of gateway.stream({ messages: [{ role: 'user', content: task }], context, signal })) {
      signal.throwIfAborted()
      if (event.type === 'usage') counts.observe(event.usage)
      if (event.type === 'tool-call') counts.nextRound()
      if (event.type === 'text-delta' && text.length < limit) {
        text += event.text.slice(0, limit - text.length)
        progress(text)
      }
      if (event.type === 'done') {
        completed = true
        return { text, usage: event.usage }
      }
    }
    throw Error('Subagent stopped without a final response')
  } finally {
    if (!completed) onInterrupted?.(counts.total)
  }
}
