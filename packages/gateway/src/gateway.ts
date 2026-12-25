import type { ModelMessage, ModelUsage, ProviderAdapter, ProviderState } from './contracts/model.js'
import { assertHistory } from './agent/history.js'
import { appendToolDelta, toToolCall, type PendingToolCall } from './agent/tool-call.js'
import { runTool } from './agent/tool-runner.js'
import { addUsage } from './agent/usage.js'
import { createRegistry } from './tools/registry.js'
import type { ReadTool, ToolHooks, ToolOverride } from './tools/tool.js'

export type GatewayEvent =
  /** `round`: the model request it came from, counted from 1. Text of a round that calls tools is a remark, not the answer. */
  | { type: 'text-delta'; text: string; round: number }
  | { type: 'tool-call'; id: string; name: string }
  /**
   * `ok`: false when the call was wrong or refused, or the tool failed. The model was told and may go on.
   * `data`: what the tool returned for the host.
   */
  | { type: 'tool-result'; id: string; name: string; ok: boolean; data?: unknown }
  /** As the provider reports it, possibly several times per round. The total stands in `done`. */
  | { type: 'usage'; usage: ModelUsage }
  | {
    type: 'done'
    /** The answer: the text of the last round. */
    text: string
    /** The whole conversation without the instructions. Save it, add the next user message, and pass it to the next turn. */
    messages: ModelMessage[]
    /** Of all rounds together. Input or output tokens are missing when a round did not report them. */
    usage: ModelUsage
  }

export type GatewayResult = Extract<GatewayEvent, { type: 'done' }>

export interface GatewayOptions<C> extends ToolHooks<C> {
  model: string
  provider: ProviderAdapter
  /** System prompt, built for every turn and never part of `messages`. */
  instructions?: string | ((ctx: C) => string | Promise<string>)
  tools?: readonly ReadTool<C>[]
  /** Replaces parts of tools, by their names. A name without a tool is an error. */
  overrides?: Readonly<Record<string, ToolOverride<C>>>
  /** Model requests per turn, the one for the answer included. Default: 5. */
  maxRounds?: number
}

export interface RunInput<C> {
  /** The conversation so far, ending with the new user message. It is copied, never changed. */
  messages: readonly ModelMessage[]
  /** Handed to tools and `instructions` as it is, never to the model. */
  context: C
  signal?: AbortSignal
}

export interface Gateway<C> {
  /** Throws when the turn cannot be finished; then there is no `done`. */
  stream(input: RunInput<C>): AsyncGenerator<GatewayEvent>
  /** A single question without a history. */
  stream(input: string, ctx: C, signal?: AbortSignal): AsyncGenerator<GatewayEvent>
  /** Reads the stream to its end and returns `done`. */
  run(input: RunInput<C>): Promise<GatewayResult>
}

/** One reply of the model, read to its end. */
interface Reply {
  text: string
  pending: PendingToolCall[]
  usage: ModelUsage
  providerState?: ProviderState
}

export function createGateway<C = undefined>(options: GatewayOptions<C>): Gateway<C> {
  const { model, provider, instructions, tools = [], overrides = {}, maxRounds = 5 } = options
  if (!Number.isSafeInteger(maxRounds) || maxRounds < 1) throw new Error('Invalid maxRounds')
  const registry = createRegistry(tools, overrides)
  const specs = [...registry.values()].map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))

  async function* readReply(messages: ModelMessage[], round: number, signal: AbortSignal): AsyncGenerator<GatewayEvent, Reply> {
    const pending = new Map<string, PendingToolCall>()
    const reply: Reply = { text: '', pending: [], usage: {} }
    let ended = false
    for await (const event of provider.stream({ model, messages, tools: specs }, signal)) {
      signal.throwIfAborted()
      if (ended) throw new Error('Event after end')
      switch (event.type) {
        case 'text-delta':
          reply.text += event.text
          yield { type: 'text-delta', text: event.text, round }
          break
        case 'usage':
          // A provider repeats its running count, so the last one stands for the round.
          reply.usage = { ...reply.usage, ...event.usage }
          yield event
          break
        case 'tool-call-delta': appendToolDelta(pending, event); break
        case 'end':
          if (event.truncated) throw new Error('Truncated provider stream')
          ended = true
          reply.providerState = event.providerState
      }
    }
    signal.throwIfAborted()
    if (!ended) throw new Error('Incomplete provider stream')
    reply.pending = [...pending.values()]
    return reply
  }

  async function* runTurn({ messages: given, context, signal = new AbortController().signal }: RunInput<C>): AsyncGenerator<GatewayEvent> {
    const messages = structuredClone([...given])
    assertHistory(messages)
    signal.throwIfAborted()
    const content = typeof instructions === 'function' ? await instructions(context) : instructions
    const system: ModelMessage[] = content ? [{ role: 'system', content }] : []
    const seen = new Set<string>()
    let usage: ModelUsage | undefined
    for (let round = 1; round <= maxRounds; round++) {
      signal.throwIfAborted()
      const reply = yield* readReply([...system, ...messages], round, signal)
      const { text, providerState } = reply
      usage = addUsage(usage, reply.usage)
      if (!reply.pending.length) {
        // Some providers refuse a history that holds an empty answer.
        if (text || providerState) messages.push({ role: 'assistant', content: text, ...(providerState && { providerState }) })
        yield { type: 'done', text, messages, usage }
        return
      }
      if (round === maxRounds) throw new Error('Round limit reached')
      const calls = reply.pending.map(toToolCall)
      for (const { call } of calls) {
        // Results could not be told apart.
        if (!call.id || seen.has(call.id)) throw new Error('Invalid or repeated call ID')
        seen.add(call.id)
      }
      messages.push({ role: 'assistant', content: text, toolCalls: calls.map(({ call }) => call), ...(providerState && { providerState }) })
      for (const parsed of calls) {
        const { id, name } = parsed.call
        yield { type: 'tool-call', id, name }
        signal.throwIfAborted()
        const { content, data, isError } = await runTool(registry, options, parsed, context, signal)
        messages.push({ role: 'tool', toolCallId: id, toolName: name, content, ...(isError && { toolSuccess: false }) })
        yield { type: 'tool-result', id, name, ok: !isError, ...(data !== undefined && { data }) }
      }
    }
  }

  function stream(input: string | RunInput<C>, ctx?: C, signal?: AbortSignal): AsyncGenerator<GatewayEvent> {
    return runTurn(typeof input === 'string' ? { messages: [{ role: 'user', content: input }], context: ctx as C, signal } : input)
  }

  async function run(input: RunInput<C>): Promise<GatewayResult> {
    for await (const event of runTurn(input)) if (event.type === 'done') return event
    throw new Error('The turn ended without a result')
  }

  return { stream, run }
}
