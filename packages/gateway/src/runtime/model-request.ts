import type { GatewayEvent } from '../contracts/events.ts'
import type { ModelRequest, ModelUsage, ProviderAdapter, ProviderState } from '../contracts/model.ts'
import type { Retry } from '../config/limits.ts'
import { untilAborted, sleep } from '../agent/abortable.ts'
import { OutputGuard } from '../agent/output-guard.ts'
import { appendToolDelta, type PendingToolCall } from '../agent/tool-call.ts'
import { retryDelay } from '../agent/retry.ts'
import { LimitError } from '../agent/limit-error.ts'
import { AGENT_MESSAGES as MSG } from '../messages/agent.ts'

/** One reply of the model, read to its end. */
export interface Reply {
  text: string
  pending: PendingToolCall[]
  usage: ModelUsage
  providerState?: ProviderState
}

type Asked = Pick<ModelRequest, 'messages' | 'tools' | 'maxOutputTokens'>

export function modelRequests(model: string, provider: ProviderAdapter, retry: Required<Retry>) {
  async function* readReply(asked: Asked, round: number, signal: AbortSignal): AsyncGenerator<GatewayEvent, Reply> {
    const pending = new Map<string, PendingToolCall>()
    const reply: Reply = { text: '', pending: [], usage: {} }
    const guard = new OutputGuard(asked.maxOutputTokens)
    const request = { model, ...asked }
    let ended = false
    for await (const event of untilAborted(provider.stream(request, signal), signal)) {
      signal.throwIfAborted()
      if (ended) throw new Error('Event after end')
      switch (event.type) {
        case 'text-delta':
          reply.text += event.text
          guard.text(reply.text)
          yield { type: 'text-delta', text: event.text, round }
          break
        case 'usage':
          // A provider repeats its running count, so the last one stands for the round.
          reply.usage = { ...reply.usage, ...event.usage }
          yield { type: 'usage', usage: event.usage, round }
          break
        case 'tool-call-delta':
          guard.arguments(event.argumentsDelta ?? '')
          appendToolDelta(pending, event)
          break
        case 'end':
          if (event.truncated) throw new LimitError('max_output_tokens', MSG.replyTooLong)
          ended = true
          reply.providerState = event.providerState
      }
    }
    signal.throwIfAborted()
    if (!ended) throw new Error('Incomplete provider stream')
    reply.pending = [...pending.values()]
    return reply
  }

  /** Reads a reply, from a new request when one failed before the host saw anything of it. `quiet`: without the text. */
  async function* requestReply(asked: Asked, round: number, signal: AbortSignal, quiet = false): AsyncGenerator<GatewayEvent, Reply> {
    for (let attempt = 0; ; attempt++) {
      const events = readReply(asked, round, signal)
      let shown = false
      try {
        for (;;) {
          const next = await events.next()
          if (next.done) return next.value
          if (quiet && next.value.type === 'text-delta') continue
          shown = true
          yield next.value
        }
      } catch (error) {
        signal.throwIfAborted()
        const delay = shown ? undefined : retryDelay(error, attempt, retry)
        if (delay === undefined) throw error
        await sleep(delay, signal)
      } finally {
        // The host may have stopped reading.
        await events.return(undefined as never)
      }
    }
  }

  return requestReply
}
