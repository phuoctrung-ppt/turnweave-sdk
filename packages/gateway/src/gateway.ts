import type { ModelMessage, ModelToolSpec, ModelUsage, ProviderAdapter, ProviderState, ToolCall } from './contracts/model.js'
import { assertHistory } from './agent/history.js'
import { appendToolDelta, toToolCall, type PendingToolCall } from './agent/tool-call.js'
import { addUsage } from './agent/usage.js'
import { AGENT_MESSAGES as MSG } from './messages/agent.js'
import { validateInput, assertSupportedSchema } from './tools/schema.js'

/** Only register trusted, read-only handlers. Authorization is enforced by the application. */
export interface ReadTool<C> extends ModelToolSpec {
  effect: 'read'
  execute(input: Record<string, unknown>, ctx: C, signal: AbortSignal): Promise<string>
}

export type GatewayEvent =
  /** `round`: the model request it came from, counted from 1. Text of a round that calls tools is a remark, not the answer. */
  | { type: 'text-delta'; text: string; round: number }
  | { type: 'tool-call'; id: string; name: string }
  /** `ok`: false when the call was wrong or the tool failed. The model was told and may go on. */
  | { type: 'tool-result'; id: string; name: string; ok: boolean }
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

export interface GatewayOptions<C> {
  model: string
  provider: ProviderAdapter
  /** System prompt, built for every turn and never part of `messages`. */
  instructions?: string | ((ctx: C) => string | Promise<string>)
  tools?: readonly ReadTool<C>[]
  /** Model requests per turn, the one for the answer included. Default: 5. */
  maxRounds?: number
  /** Hears why a tool failed. The model and the events only say that it did, because the reason may hold internals. */
  onToolError?: (error: unknown, call: ToolCall, ctx: C) => void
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

export function createGateway<C = undefined>({ model, provider, instructions, tools = [], maxRounds = 5, onToolError }: GatewayOptions<C>): Gateway<C> {
  if (!Number.isSafeInteger(maxRounds) || maxRounds < 1) throw new Error('Invalid maxRounds')
  const registry = new Map<string, ReadTool<C>>()
  for (const tool of tools) {
    if (!tool.name || registry.has(tool.name)) throw new Error('Missing or duplicate tool name')
    if (tool.effect !== 'read' || typeof tool.execute !== 'function') throw new Error('Expected a read-only tool')
    assertSupportedSchema(tool.inputSchema)
    registry.set(tool.name, { ...tool, inputSchema: structuredClone(tool.inputSchema), execute: tool.execute.bind(tool) })
  }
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

  /** What the model is told about a call. Only a cancelled turn throws. */
  async function runTool({ call, invalid }: ReturnType<typeof toToolCall>, ctx: C, signal: AbortSignal): Promise<{ ok: boolean; content: string }> {
    const tool = registry.get(call.name)
    if (!tool) return { ok: false, content: MSG.unknownTool(call.name) }
    if (invalid) return { ok: false, content: invalid }
    const errors = validateInput(tool.inputSchema, call.arguments)
    if (errors.length) return { ok: false, content: MSG.invalidToolInput(call.name, errors) }
    let content: string
    try {
      content = await tool.execute(structuredClone(call.arguments), ctx, signal)
      if (typeof content !== 'string') throw new TypeError(MSG.toolResultNotText(call.name))
    } catch (error) {
      signal.throwIfAborted()
      onToolError?.(error, structuredClone(call), ctx)
      return { ok: false, content: MSG.toolFailed(call.name) }
    }
    signal.throwIfAborted()
    return { ok: true, content }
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
        const { ok, content } = await runTool(parsed, context, signal)
        messages.push({ role: 'tool', toolCallId: id, toolName: name, content, ...(!ok && { toolSuccess: false }) })
        yield { type: 'tool-result', id, name, ok }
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
