import type { ModelMessage, ProviderState } from './contracts/model.ts'
import type { GatewayEvent, GatewayResult } from './contracts/events.ts'
import type { Gateway, GatewayOptions, RunInput } from './contracts/gateway.ts'
export type { GatewayEvent, GatewayResult } from './contracts/events.ts'
export type {
  Gateway,
  GatewayOptions,
  AddedMessage,
  Listening,
  TurnInput,
  ResumeInput,
  RunInput,
  CompactInput,
  CompactResult,
} from './contracts/gateway.ts'
import { abortable, timeLimit } from './agent/abortable.ts'
import { TokenEstimate, sizeOf } from './agent/compaction.ts'
import { contextUsage as measure, type ContextUsage } from './agent/context-usage.ts'
import { assertHistory } from './agent/history.ts'
import { LimitError } from './agent/limit-error.ts'

import { applyDecisions } from './agent/run-state.ts'
import { toToolCall } from './agent/tool-call.ts'
import { addUsage } from './agent/usage.ts'
import { check, resolveLimits, resolveRetry } from './config/limits.ts'
import { loopController } from './loop/controller.ts'
import { withoutEcho } from './loop/protocol.ts'
import { LOOP_LIMITS, REVISION_ROUNDS, Task, isLoopState, resolveKinds } from './loop/task.ts'
import { AGENT_MESSAGES as MSG } from './messages/agent.ts'
import { COMPACTION_MESSAGES } from './messages/compaction.ts'
import { compaction as createCompaction } from './runtime/compaction.ts'
import { toolDispatch } from './runtime/tool-dispatch.ts'
import type { TurnState } from './runtime/turn.ts'
import { LOOP_MESSAGES } from './messages/loop.ts'
import { createRegistry } from './tools/registry.ts'
import { modelRequests, type Reply } from './runtime/model-request.ts'

/** The model wrote too much, or the same without end. */
const wasCut = (error: unknown): error is LimitError =>
  error instanceof LimitError && (error.code === 'max_output_tokens' || error.code === 'repetition')

export function createGateway<C = undefined>(options: GatewayOptions<C>): Gateway<C> {
  const { model, provider, instructions, tools = [], overrides = {}, compaction, loop } = options
  const kinds = loop ? resolveKinds(loop) : []
  const limits = resolveLimits({
    ...options.limits,
    maxRounds: options.limits?.maxRounds ?? options.maxRounds ?? (loop && LOOP_LIMITS.maxRounds),
    maxToolCalls: options.limits?.maxToolCalls ?? (loop && LOOP_LIMITS.maxToolCalls),
  })
  const { maxRounds, maxToolCalls, maxOutputTokens, maxToolOutputBytes, toolTimeoutMs, deadlineMs } = limits
  const retry = resolveRetry(options.retry ?? {})
  if (compaction && typeof compaction.maxInputTokens !== 'function') check(COMPACTION_MESSAGES.invalidMaximum, compaction.maxInputTokens, 1)
  const registry = createRegistry(tools, overrides, typeof options.authorize === 'function')
  const specs = [...registry.values()].map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))

  const requestReply = modelRequests(model, provider, retry)
  const { compact, shortenHistory: shorten } = createCompaction(requestReply)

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
    const messages = structuredClone([...('state' in input ? input.state.messages : input.messages)])
    if (!resumed) assertHistory(messages)
    if (resumed?.state.loop) {
      if (!loop) throw new TypeError(LOOP_MESSAGES.stateNeedsLoop)
      if (!isLoopState(resumed.state.loop, kinds)) throw new TypeError(MSG.brokenState)
    }
    // A turn that began without a loop ends without one.
    const task = loop && resumed?.state.loop && new Task(structuredClone(resumed.state.loop), loop, kinds, context, specs.length > 0)
    const runId = resumed?.state.runId ?? crypto.randomUUID()
    const used = resumed?.state.used ?? { rounds: 0, toolCalls: 0 }
    if (resumed && used.rounds >= maxRounds) throw new LimitError('max_rounds', MSG.roundLimit(maxRounds))
    signal.throwIfAborted()
    const system = await systemMessages(context, signal)
    const maxInputTokens = typeof compaction?.maxInputTokens === 'function' ? compaction.maxInputTokens(context) : compaction?.maxInputTokens
    if (maxInputTokens !== undefined) check(COMPACTION_MESSAGES.invalidMaximum, maxInputTokens, 1)
    const overhead = sizeOf(system, specs)
    const state: TurnState<C> = {
      messages,
      task: task || undefined,
      runId,
      rounds: used.rounds,
      toolCalls: used.toolCalls,
      usage: resumed?.state.usage,
      seen: new Set(resumed && messages.flatMap(message => (message.role === 'assistant' ? (message.toolCalls?.map(({ id }) => id) ?? []) : []))),
      estimate: new TokenEstimate(),
      summaries: true,
    }

    async function* shortenHistory(max: number): AsyncGenerator<GatewayEvent> {
      const { messages, task, estimate, summaries, usage } = state
      const fixed = overhead + (task ? sizeOf(task.toWork(messages)) - sizeOf(messages) : 0)
      yield* shorten(max, messages, fixed, estimate, signal, summaries, usage, result => Object.assign(state, result))
    }
    const { save, report, settle, act } = toolDispatch(state, options, registry, context, signal, { maxToolCalls, maxToolOutputBytes, toolTimeoutMs })

    /** One request to the model, counted as a round. */
    async function* ask(request: ModelMessage[], quiet: boolean): AsyncGenerator<GatewayEvent, Reply> {
      signal.throwIfAborted()
      if (state.rounds >= maxRounds) throw new LimitError('max_rounds', MSG.roundLimit(maxRounds))
      state.rounds++
      const asked = { messages: [...system, ...request], tools: specs, ...(maxOutputTokens !== undefined && { maxOutputTokens }) }
      const reply = yield* requestReply(asked, state.rounds, signal, quiet)
      state.estimate.learn(overhead + sizeOf(request), reply.usage.inputTokens)
      state.usage = addUsage(state.usage, reply.usage)
      return reply
    }

    /** Takes over what the user has written since the turn began. */
    async function* listen(): AsyncGenerator<GatewayEvent> {
      const enough = state.rounds > 0 && maxRounds - state.rounds > (state.task ? REVISION_ROUNDS : 0) && state.toolCalls < maxToolCalls
      if (!input.takeMessages || !enough) return
      const added = structuredClone([...(await abortable(input.takeMessages(), signal))])
      if (!added.length) return
      if (added.some(message => typeof message?.content !== 'string')) throw new TypeError(MSG.invalidAddition)
      for (const { content, images } of added) {
        const last = state.messages.at(-1)
        // Some servers insist that user and assistant take turns.
        if (last?.role === 'user' && !last.internal) {
          const all = [...(last.images ?? []), ...(images ?? [])]
          state.messages[state.messages.length - 1] = { ...last, content: `${last.content}\n\n${content}`, ...(all.length && { images: all }) }
        } else state.messages.push({ role: 'user', content, ...(images?.length && { images }) })
        state.task?.add(content)
        yield { type: 'user-message', content, ...(images?.length && { images }) }
      }
      await abortable(save([]), signal)
      report([])
    }

    const { enter, prepare, revise, holdBack, judge, close, recheck } = loopController(
      state,
      context,
      signal,
      kinds,
      specs,
      { maxRounds, maxToolCalls, maxInputTokens },
      ask,
      shortenHistory,
      act,
    )

    if (resumed) {
      const asked = state.messages.reduce((text, message) => (message.role === 'assistant' ? message.content : text), '')
      if (yield* settle(resumed.calls, asked)) return
      if (state.task && (yield* recheck(state.task))) return
    } else if (loop) {
      const prepared = yield* prepare(loop)
      if (typeof prepared === 'string') {
        yield* enter('clarifying')
        yield { type: 'text-delta', text: prepared, round: state.rounds }
        state.messages.push({ role: 'assistant', content: prepared })
        yield { type: 'done', text: prepared, messages: state.messages, usage: state.usage ?? {}, outcome: 'blocked', evidence: [] }
        return
      }
      state.task = prepared
    }
    for (;;) {
      signal.throwIfAborted()
      let answer: { text: string; round: number; providerState?: ProviderState; quiet: boolean } | undefined
      if (state.task?.state.check) {
        // The check that the answer lacked has run. If it passed, the answer may stand as it is.
        const { draft, round } = state.task.state.check
        delete state.task.state.check
        const unmet = state.task.unmet()
        if (unmet.length) yield* holdBack(state.task, draft, unmet)
        else answer = { text: draft, round, quiet: true }
      }
      if (!answer) {
        yield* listen()
        if (loop && state.task?.state.added) yield* revise(loop, state.task, state.task.state.added)
        if (state.task) yield* enter('executing')
        if (maxInputTokens !== undefined) yield* shortenHistory(maxInputTokens)
        // Without a duty there is nothing to hold back, so the text may be read as it comes.
        const quiet = !!state.task?.requirements().verify
        // One request is left, and an answer would need a second one to be verified.
        if (state.task && (state.toolCalls > maxToolCalls || (quiet && state.rounds === maxRounds - 1))) {
          const { text, providerState } = yield* close(state.task)
          yield { type: 'text-delta', text, round: state.rounds }
          state.messages.push({ role: 'assistant', content: text, ...(providerState && { providerState }) })
          yield { type: 'done', text, messages: state.messages, usage: state.usage ?? {}, outcome: 'unfinished', evidence: state.task.state.evidence }
          return
        }
        if (quiet) state.task?.warn(maxToolCalls - state.toolCalls, maxToolCalls, maxRounds - state.rounds, maxRounds)
        const request = state.task ? state.task.toWork(state.messages) : state.messages
        if (state.task) state.task.state.hints = []
        let reply: Reply
        try {
          reply = yield* ask(request, quiet)
        } catch (error) {
          if (!state.task || !quiet || !wasCut(error)) throw error
          yield* holdBack(state.task, '', [error.code === 'repetition' ? LOOP_MESSAGES.repetition : LOOP_MESSAGES.cutAnswer])
          continue
        }
        const { pending, providerState } = reply
        const text = quiet ? withoutEcho(reply.text) : reply.text
        if (pending.length) {
          if (quiet && text) yield { type: 'text-delta', text, round: state.rounds }
          if (state.rounds === maxRounds) throw new LimitError('max_rounds', MSG.roundLimit(maxRounds))
          if (yield* act(pending.map(toToolCall), text, providerState)) return
          if (state.task && (yield* recheck(state.task))) return
          continue
        }
        if (state.task && quiet && !text.trim()) {
          yield* holdBack(state.task, reply.text, [reply.text.trim() ? LOOP_MESSAGES.echoed : LOOP_MESSAGES.emptyAnswer])
          continue
        }
        answer = { text, round: state.rounds, quiet, ...(text === reply.text && providerState && { providerState }) }
      }
      const { text, round, quiet, providerState } = answer
      let outcome: 'verified' | 'blocked' | 'answered' = 'answered'
      let unproven: string[] = []
      if (state.task && quiet) {
        const proposal = state.task.proposeCheck(state.task.unmet())
        if (proposal) {
          if (!registry.has(proposal.name)) throw new TypeError(LOOP_MESSAGES.unknownCheck(proposal.name))
          const call = { id: `check_${crypto.randomUUID()}`, ...proposal }
          state.task.state.check = { callId: call.id, draft: text, round }
          if (yield* act([{ call }], '')) return
          continue
        }
        const verdict = yield* judge(state.task, text, loop)
        if (!verdict) continue
        outcome = verdict.blocked ? 'blocked' : 'verified'
        if (!verdict.blocked) unproven = verdict.unproven
        yield { type: 'text-delta', text, round }
      }
      // Some providers refuse a history that holds an empty answer.
      if (text || providerState) state.messages.push({ role: 'assistant', content: text, ...(providerState && { providerState }) })
      yield {
        type: 'done',
        text,
        messages: state.messages,
        usage: state.usage ?? {},
        ...(state.task && { outcome, evidence: state.task.state.evidence }),
        ...(unproven.length && { unproven }),
      }
      return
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
