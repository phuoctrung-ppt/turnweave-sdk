import type { GatewayEvent } from '../contracts/events.ts'
import type { Gateway, Listening, RunInput } from '../contracts/gateway.ts'
import type { Decision, RunState } from './run-state.ts'
import type { ModelMessage, ModelUsage } from '../contracts/model.ts'
import { addUsage } from './usage.ts'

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

type Suspended = Extract<GatewayEvent, { type: 'suspended' }>

/**
 * Reads a turn through its suspensions, for a host with a user who is there to answer. `decide` gets each `suspended`. When it returns no
 * decision, or a tool of the client is pending, the event goes to the caller and the turn ends. With `state` a saved turn goes on.
 */
export async function* streamContinuations<C>(
  gateway: Pick<Gateway<C>, 'stream'>,
  input: { messages: ModelMessage[]; context: C; signal: AbortSignal; state?: RunState } & Listening,
  decide: (event: Suspended) => Promise<Decision[]> | Decision[],
): AsyncGenerator<GatewayEvent> {
  const { messages, state } = input
  const turn = { context: input.context, signal: input.signal, takeMessages: input.takeMessages }
  let request: RunInput<C> | undefined = state ? { state, decisions: [], ...turn } : { messages, ...turn }
  while (request) {
    turn.signal.throwIfAborted()
    const events: AsyncGenerator<GatewayEvent> = gateway.stream(request)
    request = undefined
    for await (const event of events) {
      if (event.type === 'suspended' && event.pending.every(({ reason }) => reason !== 'client-tool')) {
        const decisions = await decide(event)
        if (decisions.length) {
          request = { state: event.state, decisions, ...turn }
          break
        }
      }
      yield event
    }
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
