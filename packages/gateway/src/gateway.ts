import type { ModelMessage, ModelUsage, ProviderAdapter, ProviderState } from './contracts/model.js'
import { abortable, sleep, timeLimit, untilAborted } from './agent/abortable.js'
import { assertHistory } from './agent/history.js'
import { LimitError } from './agent/limit-error.js'
import { OutputGuard } from './agent/output-guard.js'
import { retryDelay } from './agent/retry.js'
import { appendToolDelta, toToolCall, type PendingToolCall } from './agent/tool-call.js'
import { cutOutput, runTool } from './agent/tool-runner.js'
import { addUsage } from './agent/usage.js'
import { resolveLimits, resolveRetry, type Limits, type Retry } from './config/limits.js'
import { AGENT_MESSAGES as MSG } from './messages/agent.js'
import { createRegistry } from './tools/registry.js'
import type { Tool, ToolHooks, ToolOverride } from './tools/tool.js'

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
  tools?: readonly Tool<C>[]
  /** Replaces parts of tools, by their names. A name without a tool is an error. */
  overrides?: Readonly<Record<string, ToolOverride<C>>>
  limits?: Limits
  /** `false` turns it off. */
  retry?: false | Retry
  /** @deprecated Use `limits.maxRounds`. */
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
  const { model, provider, instructions, tools = [], overrides = {} } = options
  const limits = resolveLimits({ ...options.limits, maxRounds: options.limits?.maxRounds ?? options.maxRounds })
  const { maxRounds, maxToolCalls, maxOutputTokens, maxToolOutputBytes, toolTimeoutMs, deadlineMs } = limits
  const retry = resolveRetry(options.retry ?? {})
  const registry = createRegistry(tools, overrides, typeof options.authorize === 'function')
  const specs = [...registry.values()].map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))

  async function* readReply(messages: ModelMessage[], round: number, signal: AbortSignal): AsyncGenerator<GatewayEvent, Reply> {
    const pending = new Map<string, PendingToolCall>()
    const reply: Reply = { text: '', pending: [], usage: {} }
    const guard = new OutputGuard(maxOutputTokens)
    const request = { model, messages, tools: specs, ...(maxOutputTokens !== undefined && { maxOutputTokens }) }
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
          yield event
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

  /** Reads a reply, from a new request when one failed before the host saw anything of it. */
  async function* requestReply(messages: ModelMessage[], round: number, signal: AbortSignal): AsyncGenerator<GatewayEvent, Reply> {
    for (let attempt = 0; ; attempt++) {
      const events = readReply(messages, round, signal)
      let shown = false
      try {
        for (;;) {
          const next = await events.next()
          if (next.done) return next.value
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

  async function* runTurn(input: RunInput<C>): AsyncGenerator<GatewayEvent> {
    if (deadlineMs === undefined) return yield* runRounds(input, input.signal ?? new AbortController().signal)
    const deadline = timeLimit(deadlineMs, () => new LimitError('deadline', MSG.deadline(deadlineMs)), input.signal)
    try { yield* runRounds(input, deadline.signal) } catch (error) {
      // Whatever broke off because of it, the deadline is the reason.
      throw deadline.expired() ? deadline.signal.reason : error
    } finally { deadline.clear() }
  }

  async function* runRounds({ messages: given, context }: RunInput<C>, signal: AbortSignal): AsyncGenerator<GatewayEvent> {
    const messages = structuredClone([...given])
    assertHistory(messages)
    signal.throwIfAborted()
    const content = typeof instructions === 'function' ? await abortable(instructions(context), signal) : instructions
    const system: ModelMessage[] = content ? [{ role: 'system', content }] : []
    const seen = new Set<string>()
    let usage: ModelUsage | undefined
    for (let round = 1; round <= maxRounds; round++) {
      signal.throwIfAborted()
      const reply = yield* requestReply([...system, ...messages], round, signal)
      const { text, providerState } = reply
      usage = addUsage(usage, reply.usage)
      if (!reply.pending.length) {
        // Some providers refuse a history that holds an empty answer.
        if (text || providerState) messages.push({ role: 'assistant', content: text, ...(providerState && { providerState }) })
        yield { type: 'done', text, messages, usage }
        return
      }
      if (round === maxRounds) throw new LimitError('max_rounds', MSG.roundLimit(maxRounds))
      const calls = reply.pending.map(toToolCall)
      for (const { call } of calls) {
        // Results could not be told apart.
        if (!call.id || seen.has(call.id)) throw new Error('Invalid or repeated call ID')
        seen.add(call.id)
      }
      if (seen.size > maxToolCalls) throw new LimitError('max_tool_calls', MSG.toolCallLimit(maxToolCalls))
      messages.push({ role: 'assistant', content: text, toolCalls: calls.map(({ call }) => call), ...(providerState && { providerState }) })
      for (const parsed of calls) {
        const { id, name } = parsed.call
        yield { type: 'tool-call', id, name }
        signal.throwIfAborted()
        const { content, data, isError } = await runTool(registry, options, parsed, context, signal, toolTimeoutMs)
        messages.push({ role: 'tool', toolCallId: id, toolName: name, content: cutOutput(content, maxToolOutputBytes), ...(isError && { toolSuccess: false }) })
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
