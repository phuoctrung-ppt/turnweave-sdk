import type { ModelMessage, ModelRequest, ModelUsage, ProviderAdapter, ProviderState } from './contracts/model.ts'
import { abortable, sleep, timeLimit, untilAborted } from './agent/abortable.ts'
import { TokenEstimate, budget, sizeOf, split, transcript, withSummary, type Compaction } from './agent/compaction.ts'
import { contextUsage as measure, type ContextUsage } from './agent/context-usage.ts'
import { assertHistory, assertPairs } from './agent/history.ts'
import { LimitError } from './agent/limit-error.ts'
import { OutputGuard } from './agent/output-guard.ts'
import { retryDelay } from './agent/retry.ts'
import { applyDecisions, operationKey, withoutAnswers, type Decision, type OpenCall, type Pending, type RunState } from './agent/run-state.ts'
import { appendToolDelta, toToolCall, type PendingToolCall } from './agent/tool-call.ts'
import { cutOutput, runTool } from './agent/tool-runner.ts'
import { addUsage } from './agent/usage.ts'
import { check, resolveLimits, resolveRetry, type Limits, type Retry } from './config/limits.ts'
import { AGENT_MESSAGES as MSG } from './messages/agent.ts'
import { COMPACTION_MESSAGES } from './messages/compaction.ts'
import { createRegistry } from './tools/registry.ts'
import type { ClientTool, Tool, ToolHooks, ToolOverride } from './tools/tool.ts'

export type GatewayEvent =
  /** `round`: the model request it came from, counted from 1. Text of a round that calls tools is a remark, not the answer. */
  | { type: 'text-delta'; text: string; round: number }
  | { type: 'tool-call'; id: string; name: string }
  /**
   * `ok`: false when the call was wrong or refused, or the tool failed. The model was told and may go on.
   * `data`: what the tool returned for the host.
   */
  | { type: 'tool-result'; id: string; name: string; ok: boolean; data?: unknown }
  /**
   * The history got shorter, see `compaction`. Tokens are estimates for the whole request.
   * `summarized`: older messages gave way to a summary. Otherwise only long results of older tool calls were removed.
   */
  | { type: 'compaction'; summarized: boolean; beforeTokens: number; afterTokens: number }
  /** As the provider reports it, possibly several times per round, but not for a summary. The total stands in `done`. */
  | { type: 'usage'; usage: ModelUsage }
  /**
   * Instead of `done`: the turn waits for a person or a client. Store `state`, end the request, and go on with `{ state, decisions }` when
   * the answers are there, in any process. Calls that stand behind an open one wait too, so that everything runs in the order of the model.
   */
  | {
      type: 'suspended'
      /** What the model said along with its calls. */
      text: string
      /** For your server only. */
      state: RunState
      /**
       * The conversation as if nobody ever answered. Save it like that of `done`: when the user asks something else, go on with it and drop
       * `state`. When `state` is resumed instead, the `messages` of its end replace it.
       */
      messages: ModelMessage[]
      /** What to show to the user or hand to the client. */
      pending: Pending[]
      /** Of the turn so far. `done` counts it again. */
      usage: ModelUsage
    }
  | {
      type: 'done'
      /** The answer: the text of the last round. */
      text: string
      /**
       * The whole conversation without the instructions. Save it, add the next user message, and pass it to the next turn. After a
       * `compaction` it is the shorter one: to show the user everything, keep a record of your own.
       */
      messages: ModelMessage[]
      /** Of all rounds together, and of summaries. Input or output tokens are missing when a round did not report them. */
      usage: ModelUsage
    }

export type GatewayResult = Extract<GatewayEvent, { type: 'done' | 'suspended' }>

export interface GatewayOptions<C> extends ToolHooks<C> {
  model: string
  provider: ProviderAdapter
  /** System prompt, built for every turn and never part of `messages`. */
  instructions?: string | ((ctx: C) => string | Promise<string>)
  /** One without `execute` is run by the client, see `ClientTool`. */
  tools?: readonly (Tool<C> | ClientTool)[]
  /** Replaces parts of tools, by their names. A name without a tool is an error. */
  overrides?: Readonly<Record<string, ToolOverride<C>>>
  /**
   * Save `state` in place of the last one. It is awaited when the model asks for a tool with the effect `write`, so that a crash while a user
   * is being asked loses nothing, and again right before and after that tool runs. When it throws, the turn ends and no tool runs any more. After a crash go on with `{ state, decisions: [] }`: a tool that was running then is not run again but `pending`
   * with the reason `unknown-outcome`. Drop the state at the end of the turn, `suspended` has one of its own. Unset: nothing of the kind.
   */
  onCheckpoint?(state: RunState, ctx: C, signal: AbortSignal): Promise<void>
  limits?: Limits
  /** Keeps long conversations within the context window of the model. Unset: the history is sent as it is, however long. */
  compaction?: Compaction<C>
  /** `false` turns it off. */
  retry?: false | Retry
  /** @deprecated Use `limits.maxRounds`. */
  maxRounds?: number
}

export interface TurnInput<C> {
  /** The conversation so far, ending with the new user message. It is copied, never changed. */
  messages: readonly ModelMessage[]
  /** Handed to tools and `instructions` as it is, never to the model. */
  context: C
  signal?: AbortSignal
}

export interface ResumeInput<C> {
  /** Of `suspended` or `onCheckpoint`. Only one request may go on with it: take it out of your store in the same step as you read it. */
  state: RunState
  /** For the calls in `pending`. The turn is suspended again while one is missing. */
  decisions: readonly Decision[]
  /** Build it anew from the request at hand. */
  context: C
  signal?: AbortSignal
}

export type RunInput<C> = TurnInput<C> | ResumeInput<C>

export interface CompactInput {
  /** The conversation so far, such as `messages` of the last `done`. It is copied, never changed. */
  messages: readonly ModelMessage[]
  /** What the summary must not miss, in the words of the user. */
  focus?: string
  signal?: AbortSignal
}

export interface CompactResult {
  /** The summary and the last exchange. The same as before when there is nothing to summarize, or when a summary would not be shorter. */
  messages: ModelMessage[]
  summarized: boolean
  /** Estimates for the messages alone, without instructions and tools. */
  beforeTokens: number
  afterTokens: number
  usage: ModelUsage
}

export interface Gateway<C> {
  /** Ends with `done` or `suspended`. Throws when the turn cannot go on; then there is neither. */
  stream(input: RunInput<C>): AsyncGenerator<GatewayEvent>
  /** A single question without a history. */
  stream(input: string, ctx: C, signal?: AbortSignal): AsyncGenerator<GatewayEvent>
  /** Reads the stream to its end and returns the last event. It is `suspended` only with `ask` or a `ClientTool`. */
  run(input: RunInput<C>): Promise<GatewayResult>
  /** Summarizes the conversation now, between two turns. It needs no `compaction` option. Throws when the model fails. */
  compact(input: CompactInput): Promise<CompactResult>
  /**
   * What fills the context window: instructions, tools and conversation, for a display. It builds the instructions but asks no model.
   * `totalTokens`: what the provider reported last, input and output together. It is shared out among the parts; without it the total is an
   * estimate too.
   */
  contextUsage(input: Omit<TurnInput<C>, 'signal'> & { totalTokens?: number }): Promise<ContextUsage>
}

/** For `compact` when no longest request is known. */
const TRANSCRIPT_BYTES = 200_000

/** One reply of the model, read to its end. */
interface Reply {
  text: string
  pending: PendingToolCall[]
  usage: ModelUsage
  providerState?: ProviderState
}

export function createGateway<C = undefined>(options: GatewayOptions<C>): Gateway<C> {
  const { model, provider, instructions, tools = [], overrides = {}, compaction } = options
  const limits = resolveLimits({ ...options.limits, maxRounds: options.limits?.maxRounds ?? options.maxRounds })
  const { maxRounds, maxToolCalls, maxOutputTokens, maxToolOutputBytes, toolTimeoutMs, deadlineMs } = limits
  const retry = resolveRetry(options.retry ?? {})
  if (compaction && typeof compaction.maxInputTokens !== 'function') check(COMPACTION_MESSAGES.invalidMaximum, compaction.maxInputTokens, 1)
  const registry = createRegistry(tools, overrides, typeof options.authorize === 'function')
  const specs = [...registry.values()].map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))

  async function* readReply(
    asked: Pick<ModelRequest, 'messages' | 'tools' | 'maxOutputTokens'>,
    round: number,
    signal: AbortSignal,
  ): AsyncGenerator<GatewayEvent, Reply> {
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
  async function* requestReply(
    asked: Pick<ModelRequest, 'messages' | 'tools' | 'maxOutputTokens'>,
    round: number,
    signal: AbortSignal,
  ): AsyncGenerator<GatewayEvent, Reply> {
    for (let attempt = 0; ; attempt++) {
      const events = readReply(asked, round, signal)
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

  async function summarize(older: readonly ModelMessage[], maxBytes: number, signal: AbortSignal, focus?: string) {
    const events = requestReply(
      {
        messages: [
          { role: 'system', content: COMPACTION_MESSAGES.instructions },
          { role: 'user', content: COMPACTION_MESSAGES.request(transcript(older, maxBytes), focus) },
        ],
        tools: [],
      },
      0,
      signal,
    )
    for (;;) {
      const next = await events.next()
      if (!next.done) continue
      const text = next.value.text.trim()
      if (!text || next.value.pending.length) throw new Error(COMPACTION_MESSAGES.noSummary)
      return { text, usage: next.value.usage }
    }
  }

  async function compact({ messages: given, focus, signal = new AbortController().signal }: CompactInput): Promise<CompactResult> {
    const messages = structuredClone([...given])
    assertPairs(messages)
    signal.throwIfAborted()
    const estimate = new TokenEstimate()
    const beforeTokens = estimate.of(sizeOf(messages))
    const { older, kept, replaced } = split(messages, 0)
    if (!replaced) return { messages, summarized: false, beforeTokens, afterTokens: beforeTokens, usage: {} }
    const { text, usage } = await summarize(older, TRANSCRIPT_BYTES, signal, focus)
    const shorter = withSummary(text, kept)
    const afterTokens = estimate.of(sizeOf(shorter))
    if (afterTokens >= beforeTokens) return { messages, summarized: false, beforeTokens, afterTokens: beforeTokens, usage }
    return { messages: shorter, summarized: true, beforeTokens, afterTokens, usage }
  }

  async function systemMessages(context: C, signal: AbortSignal): Promise<ModelMessage[]> {
    const content = typeof instructions === 'function' ? await abortable(instructions(context), signal) : instructions
    return content ? [{ role: 'system', content }] : []
  }

  async function contextUsage({ messages, context, totalTokens }: Parameters<Gateway<C>['contextUsage']>[0]): Promise<ContextUsage> {
    if (totalTokens !== undefined) check('totalTokens', totalTokens, 0)
    return measure(await systemMessages(context, new AbortController().signal), specs, messages, totalTokens)
  }

  async function* runTurn(input: RunInput<C>): AsyncGenerator<GatewayEvent> {
    if (deadlineMs === undefined) return yield* runRounds(input, input.signal ?? new AbortController().signal)
    const deadline = timeLimit(deadlineMs, () => new LimitError('deadline', MSG.deadline(deadlineMs)), input.signal)
    try {
      yield* runRounds(input, deadline.signal)
    } catch (error) {
      // Whatever broke off because of it, the deadline is the reason.
      throw deadline.expired() ? deadline.signal.reason : error
    } finally {
      deadline.clear()
    }
  }

  async function* runRounds(input: RunInput<C>, signal: AbortSignal): AsyncGenerator<GatewayEvent> {
    const { context } = input
    const resumed = 'state' in input ? { state: input.state, calls: applyDecisions(input.state, input.decisions) } : undefined
    let messages = structuredClone([...('state' in input ? input.state.messages : input.messages)])
    if (!resumed) assertHistory(messages)
    const runId = resumed?.state.runId ?? crypto.randomUUID()
    let { rounds, toolCalls } = resumed?.state.used ?? { rounds: 0, toolCalls: 0 }
    if (resumed && rounds >= maxRounds) throw new LimitError('max_rounds', MSG.roundLimit(maxRounds))
    signal.throwIfAborted()
    const system = await systemMessages(context, signal)
    const maxInputTokens = typeof compaction?.maxInputTokens === 'function' ? compaction.maxInputTokens(context) : compaction?.maxInputTokens
    if (maxInputTokens !== undefined) check(COMPACTION_MESSAGES.invalidMaximum, maxInputTokens, 1)
    const fixed = sizeOf(system, specs)
    const estimate = new TokenEstimate()
    const seen = new Set(resumed && messages.flatMap(message => (message.role === 'assistant' ? (message.toolCalls?.map(({ id }) => id) ?? []) : [])))
    let usage = resumed?.state.usage
    let summaries = true

    /** Whatever goes wrong with the summary, the turn goes on: the request may still be short enough. */
    async function* shortenHistory(max: number): AsyncGenerator<GatewayEvent> {
      const size = fixed + sizeOf(messages)
      const beforeTokens = estimate.of(size)
      if (beforeTokens <= max) return
      const bounds = budget(size, beforeTokens, max)
      const { older, kept, shortened, replaced } = split(messages, bounds.recent)
      let result = shortened
      let summarized = false
      const least = sizeOf(shortened)
      if (summaries && fixed + least > bounds.enough && replaced >= bounds.worth) {
        try {
          const summary = await summarize(older, bounds.transcript, signal)
          usage = addUsage(usage, summary.usage)
          const shorter = withSummary(summary.text, kept)
          summarized = sizeOf(shorter) < least
          if (summarized) result = shorter
        } catch {
          signal.throwIfAborted()
        }
        // Asking again in every round would cost much and hardly end better.
        summaries = summarized
      }
      const after = fixed + sizeOf(result)
      if (after >= size) return
      messages = result
      yield { type: 'compaction', summarized, beforeTokens, afterTokens: estimate.of(after) }
    }

    const stateWith = (calls: OpenCall[]): RunState => ({
      schemaVersion: 1,
      runId,
      messages,
      calls,
      used: { rounds, toolCalls },
      usage: { ...usage },
    })
    const save = async (calls: OpenCall[]) => {
      await options.onCheckpoint?.(structuredClone(stateWith(calls)), context, signal)
    }

    /** Runs the calls in their order. True when some are left open, and then the turn is over for now. */
    async function* settle(steps: OpenCall[], text: string): AsyncGenerator<GatewayEvent, boolean> {
      const calls: OpenCall[] = []
      for (const [index, step] of steps.entries()) {
        const { id, name } = step
        const rest = steps.slice(index + 1)
        if (step.untouched) yield { type: 'tool-call', id, name }
        signal.throwIfAborted()
        const outcome = await runTool(
          {
            registry,
            hooks: options,
            ctx: context,
            signal,
            timeoutMs: toolTimeoutMs,
            runId,
            checkpoint: options.onCheckpoint && (running => save([running, ...rest])),
          },
          step,
          calls.length > 0,
        )
        if ('open' in outcome) {
          calls.push(outcome.open)
          continue
        }
        const { content, data, isError } = outcome.result
        messages.push({
          role: 'tool',
          toolCallId: id,
          toolName: name,
          content: cutOutput(content, maxToolOutputBytes),
          ...(isError && { toolSuccess: false }),
        })
        // Nothing is open before this call, or it would not have run.
        if (outcome.wrote) await abortable(save(rest), signal)
        yield { type: 'tool-result', id, name, ok: !isError, ...(data !== undefined && { data }) }
      }
      if (!calls.length) return false
      const pending: Pending[] = []
      for (const { id, name, arguments: input, reason } of calls) {
        if (reason) pending.push({ id, name, arguments: structuredClone(input), reason, operationKey: await operationKey(runId, id) })
      }
      yield {
        type: 'suspended',
        text,
        pending,
        messages: withoutAnswers(messages, calls),
        usage: { ...usage },
        state: stateWith(calls),
      }
      return true
    }

    if (resumed) {
      const asked = messages.reduce((text, message) => (message.role === 'assistant' ? message.content : text), '')
      if (yield* settle(resumed.calls, asked)) return
    }
    for (let round = rounds + 1; round <= maxRounds; round++) {
      rounds = round
      signal.throwIfAborted()
      if (maxInputTokens !== undefined) yield* shortenHistory(maxInputTokens)
      const reply = yield* requestReply(
        { messages: [...system, ...messages], tools: specs, ...(maxOutputTokens !== undefined && { maxOutputTokens }) },
        round,
        signal,
      )
      const { text, providerState } = reply
      estimate.learn(fixed + sizeOf(messages), reply.usage.inputTokens)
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
      toolCalls += calls.length
      if (toolCalls > maxToolCalls) throw new LimitError('max_tool_calls', MSG.toolCallLimit(maxToolCalls))
      messages.push({ role: 'assistant', content: text, toolCalls: calls.map(({ call }) => call), ...(providerState && { providerState }) })
      const steps = calls.map(({ call, invalid }): OpenCall => ({
        ...call,
        untouched: true,
        ...(invalid && registry.has(call.name) && { refused: { content: invalid, isError: true } }),
      }))
      const writes = steps.some(({ name, refused }) => !refused && registry.get(name)?.effect === 'write' && registry.get(name)?.execute)
      if (writes) await abortable(save(steps), signal)
      if (yield* settle(steps, text)) return
    }
  }

  function stream(input: string | RunInput<C>, ctx?: C, signal?: AbortSignal): AsyncGenerator<GatewayEvent> {
    return runTurn(typeof input === 'string' ? { messages: [{ role: 'user', content: input }], context: ctx as C, signal } : input)
  }

  async function run(input: RunInput<C>): Promise<GatewayResult> {
    for await (const event of runTurn(input)) if (event.type === 'done' || event.type === 'suspended') return event
    throw new Error('The turn ended without a result')
  }

  return { stream, run, compact, contextUsage }
}
