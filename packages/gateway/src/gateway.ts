import { ProviderError, type ModelMessage, type ModelRequest, type ModelUsage, type ProviderAdapter, type ProviderState } from './contracts/model.ts'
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
import type { Evidence, Loop, LoopPhase, TaskContract } from './loop/loop.ts'
import {
  fallbackContract,
  readContract,
  readQuestions,
  readVerdict,
  smallTalkContract,
  withoutEcho,
  type Verdict as Judgement,
} from './loop/protocol.ts'
import { LOOP_LIMITS, REVISION_ROUNDS, Task, answered, isLoopState, questionOf, resolveKinds, say } from './loop/task.ts'
import { AGENT_MESSAGES as MSG } from './messages/agent.ts'
import { COMPACTION_MESSAGES } from './messages/compaction.ts'
import { LOOP_MESSAGES } from './messages/loop.ts'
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
  /** As the provider reports it, possibly several times per `round`, but not for a summary. The total stands in `done`. */
  | { type: 'usage'; usage: ModelUsage; round: number }
  /** The turn has taken over a message of `takeMessages`, and the model sees it from now on. */
  | ({ type: 'user-message' } & AddedMessage)
  /** Only with `loop`: what the turn does from now on. */
  | { type: 'phase'; phase: LoopPhase }
  /** Only with `loop`: how the model understood the request. It comes again when a message of `takeMessages` changed it. */
  | { type: 'contract'; contract: TaskContract }
  /** Only with `loop`: an answer that is not shown, and why. The model goes on, unless there were too many. */
  | { type: 'held-back'; text: string; issues: string[] }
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
      /**
       * Only with `loop`. `verified`: the answer holds against contract and evidence. `blocked`: it claims no result, but asks for something
       * or says what prevents the task. `unfinished`: the turn ran out of rounds or tool calls, and nobody verified what the answer says about
       * it. `answered`: there was nothing to verify.
       */
      outcome?: 'verified' | 'blocked' | 'answered' | 'unfinished'
      /** Only with `loop`: the calls that the answer may rest on. */
      evidence?: Evidence[]
      /**
       * Only with the outcome `verified`, and only when there is something: what the user asked for and no tool could show, such as whether they
       * like the result. In the words of the model, for the user. Show it, because `verified` says nothing about it.
       */
      unproven?: string[]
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
  /** With `loop` the defaults are 30 rounds, which count the requests of every phase, and 100 tool calls. */
  limits?: Limits
  /**
   * Makes the model plan, work, and prove its answer before the user sees it. Costs at least two more requests for each task, and the text of
   * the answer comes in one piece. Unset: the first answer is the answer.
   */
  loop?: Loop<C>
  /** Keeps long conversations within the context window of the model. Unset: the history is sent as it is, however long. */
  compaction?: Compaction<C>
  /** `false` turns it off. */
  retry?: false | Retry
  /** @deprecated Use `limits.maxRounds`. */
  maxRounds?: number
}

/** What the user writes while a turn runs. */
export type AddedMessage = Pick<Extract<ModelMessage, { role: 'user' }>, 'content' | 'images'>

export interface Listening {
  /**
   * What the user has written since the last call, oldest first, for a turn that shall hear them while it works. It is asked before the
   * requests to the model that follow the first one, and never while a tool runs. Remove from your queue what you return: the turn has it then,
   * and an event `user-message` says so. With `onCheckpoint` the state is saved right after. A turn that is about to end, or has little left of
   * its limits, does not ask any more. So look into the queue after `done`, and begin a new turn with what is still there. When it throws, the
   * turn ends.
   */
  takeMessages?(): readonly AddedMessage[] | Promise<readonly AddedMessage[]>
}

export interface TurnInput<C> extends Listening {
  /** The conversation so far, ending with the new user message. It is copied, never changed. */
  messages: readonly ModelMessage[]
  /** Handed to tools and `instructions` as it is, never to the model. */
  context: C
  signal?: AbortSignal
}

export interface ResumeInput<C> extends Listening {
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
  async function* requestReply(
    asked: Pick<ModelRequest, 'messages' | 'tools' | 'maxOutputTokens'>,
    round: number,
    signal: AbortSignal,
    quiet = false,
  ): AsyncGenerator<GatewayEvent, Reply> {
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
    if (resumed?.state.loop) {
      if (!loop) throw new TypeError(LOOP_MESSAGES.stateNeedsLoop)
      if (!isLoopState(resumed.state.loop, kinds)) throw new TypeError(MSG.brokenState)
    }
    // A turn that began without a loop ends without one.
    let task = loop && resumed?.state.loop && new Task(structuredClone(resumed.state.loop), loop, kinds, context, specs.length > 0)
    const runId = resumed?.state.runId ?? crypto.randomUUID()
    let { rounds, toolCalls } = resumed?.state.used ?? { rounds: 0, toolCalls: 0 }
    if (resumed && rounds >= maxRounds) throw new LimitError('max_rounds', MSG.roundLimit(maxRounds))
    signal.throwIfAborted()
    const system = await systemMessages(context, signal)
    const maxInputTokens = typeof compaction?.maxInputTokens === 'function' ? compaction.maxInputTokens(context) : compaction?.maxInputTokens
    if (maxInputTokens !== undefined) check(COMPACTION_MESSAGES.invalidMaximum, maxInputTokens, 1)
    const overhead = sizeOf(system, specs)
    const estimate = new TokenEstimate()
    const seen = new Set(resumed && messages.flatMap(message => (message.role === 'assistant' ? (message.toolCalls?.map(({ id }) => id) ?? []) : [])))
    let usage = resumed?.state.usage
    let summaries = true

    /** Whatever goes wrong with the summary, the turn goes on: the request may still be short enough. */
    async function* shortenHistory(max: number): AsyncGenerator<GatewayEvent> {
      const fixed = overhead + (task ? sizeOf(task.toWork(messages)) - sizeOf(messages) : 0)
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
      schemaVersion: task ? 2 : 1,
      runId,
      messages,
      calls,
      used: { rounds, toolCalls },
      usage: { ...usage },
      ...(task && { loop: task.state }),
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
        if (task && !calls.length) await abortable(task.sourceChanged(signal), signal)
        if (task && step.untouched && !step.refused) {
          const reason = await task.withdraw(step)
          if (reason) step.refused = { content: reason, isError: true }
        }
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
        if (task && outcome.finished) {
          const { finished: call, durationMs } = outcome
          const effect = registry.get(name)?.effect ?? 'write'
          await abortable(
            task.record({ call, effect, result: outcome.result, durationMs }, signal, error =>
              options.onToolError?.(error, structuredClone(call), context),
            ),
            signal,
          )
        }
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

    /** One request to the model, counted as a round. */
    async function* ask(request: ModelMessage[], quiet: boolean): AsyncGenerator<GatewayEvent, Reply> {
      signal.throwIfAborted()
      if (rounds >= maxRounds) throw new LimitError('max_rounds', MSG.roundLimit(maxRounds))
      rounds++
      const asked = { messages: [...system, ...request], tools: specs, ...(maxOutputTokens !== undefined && { maxOutputTokens }) }
      const reply = yield* requestReply(asked, rounds, signal, quiet)
      estimate.learn(overhead + sizeOf(request), reply.usage.inputTokens)
      usage = addUsage(usage, reply.usage)
      return reply
    }

    /** Takes over the calls of a reply and runs them. True when the turn is over for now. */
    async function* act(calls: ReturnType<typeof toToolCall>[], text: string, providerState?: ProviderState): AsyncGenerator<GatewayEvent, boolean> {
      for (const { call } of calls) {
        // Results could not be told apart.
        if (!call.id || seen.has(call.id)) throw new Error('Invalid or repeated call ID')
        seen.add(call.id)
      }
      const room = Math.max(0, maxToolCalls - toolCalls)
      toolCalls += calls.length
      if (!task && toolCalls > maxToolCalls) throw new LimitError('max_tool_calls', MSG.toolCallLimit(maxToolCalls))
      messages.push({ role: 'assistant', content: text, toolCalls: calls.map(({ call }) => call), ...(providerState && { providerState }) })
      const steps = calls.map(({ call, invalid }, index): OpenCall => {
        const problem = index >= room ? LOOP_MESSAGES.outOfCalls : registry.has(call.name) ? invalid : undefined
        return { ...call, untouched: true, ...(problem && { refused: { content: problem, isError: true } }) }
      })
      const writes = steps.some(({ name, refused }) => !refused && registry.get(name)?.effect === 'write' && registry.get(name)?.execute)
      if (writes) await abortable(save(steps), signal)
      return yield* settle(steps, text)
    }

    /** Takes over what the user has written since the turn began. */
    async function* listen(): AsyncGenerator<GatewayEvent> {
      const enough = rounds > 0 && maxRounds - rounds > (task ? REVISION_ROUNDS : 0) && toolCalls < maxToolCalls
      if (!input.takeMessages || !enough) return
      const added = structuredClone([...(await abortable(input.takeMessages(), signal))])
      if (!added.length) return
      if (added.some(message => typeof message?.content !== 'string')) throw new TypeError(MSG.invalidAddition)
      for (const { content, images } of added) {
        const last = messages.at(-1)
        // Some servers insist that user and assistant take turns.
        if (last?.role === 'user' && !last.internal) {
          const all = [...(last.images ?? []), ...(images ?? [])]
          messages[messages.length - 1] = { ...last, content: `${last.content}\n\n${content}`, ...(all.length && { images: all }) }
        } else messages.push({ role: 'user', content, ...(images?.length && { images }) })
        task?.add(content)
        yield { type: 'user-message', content, ...(images?.length && { images }) }
      }
      await abortable(save([]), signal)
    }

    // ── Loop ────────────────────────────────────────────────

    const clarify = loop?.clarify !== false
    let phase: LoopPhase | undefined
    function* enter(next: LoopPhase): Generator<GatewayEvent> {
      if (phase === next) return
      phase = next
      yield { type: 'phase', phase }
    }

    /** Asks for JSON until `read` can make something of the reply. The tools stay in the request, because servers want them with a history that holds calls. */
    async function* control<T>(
      next: Exclude<LoopPhase, 'executing' | 'clarifying'>,
      request: ModelMessage[],
      attempts: number,
      read: (text: string) => T | undefined,
    ): AsyncGenerator<GatewayEvent, T | undefined> {
      yield* enter(next)
      let asked = request
      for (let attempt = 1; ; attempt++) {
        let problem: string
        let said = ''
        try {
          const reply = yield* ask(asked, true)
          said = reply.text
          const value = reply.pending.length ? undefined : read(said)
          if (value !== undefined) return value
          problem = reply.pending.length ? LOOP_MESSAGES.noTools : said.trim() ? LOOP_MESSAGES.notJson : LOOP_MESSAGES.empty
        } catch (error) {
          if (!wasCut(error)) throw error
          problem = LOOP_MESSAGES.cutReply
        }
        if (attempt === attempts) return undefined
        asked = say(answered(request, said), LOOP_MESSAGES.repair(next, problem, kinds, clarify))
      }
    }

    /** Returns the questions to the user when the work cannot begin. */
    async function* prepare(loop: Loop<C>): AsyncGenerator<GatewayEvent, Task<C> | string> {
      const question = questionOf(messages)
      let contract = smallTalkContract(question)
      let fallback = false
      if (!contract) {
        if (maxInputTokens !== undefined) yield* shortenHistory(maxInputTokens)
        const names = specs.map(({ name }) => name)
        const request = say(messages, LOOP_MESSAGES.prepare(kinds, names, clarify, loop.guidance?.preparing))
        const reply = yield* control('preparing', request, 2, text => {
          const questions = clarify ? readQuestions(text) : undefined
          return questions ?? readContract(text, kinds)
        })
        if (typeof reply === 'string') return reply
        contract = reply
        fallback = !contract
        contract ??= fallbackContract(question)
      }
      yield { type: 'contract', contract: structuredClone(contract) }
      const started = Task.start(contract, fallback, loop, kinds, context, specs.length > 0)
      await abortable(started.sourceChanged(signal), signal)
      return started
    }

    /** Brings the contract up to date with what the user has added. */
    async function* revise(loop: Loop<C>, task: Task<C>, added: readonly string[]): AsyncGenerator<GatewayEvent> {
      if (!added.every(text => smallTalkContract(text))) {
        if (maxInputTokens !== undefined) yield* shortenHistory(maxInputTokens)
        const names = specs.map(({ name }) => name)
        const request = say(messages, LOOP_MESSAGES.revise(task.state.contract, added, kinds, names, loop.guidance?.preparing))
        task.revise(yield* control('preparing', request, 2, text => readContract(text, kinds)))
        yield { type: 'contract', contract: structuredClone(task.state.contract) }
      }
      delete task.state.added
    }

    function* holdBack(task: Task<C>, text: string, issues: string[]): Generator<GatewayEvent> {
      yield { type: 'held-back', text, issues }
      if (task.reject(text, issues, messages)) throw new LimitError('no_progress', MSG.noProgress(task.state.rejections))
    }

    /** Decides on an answer that nobody has seen. Undefined when it is held back. */
    async function* judge(task: Task<C>, text: string): AsyncGenerator<GatewayEvent, Judgement | undefined> {
      const changed = async () => {
        const moved = await abortable(task.sourceChanged(signal), signal)
        if (moved) task.disturb()
        return moved
      }
      if (await changed()) return yield* holdBack(task, text, [LOOP_MESSAGES.sourceChanged])
      const needs = task.requirements()
      const unmet = task.unmet(needs)
      const unusable = (next: LoopPhase) => new ProviderError('invalid_stream', LOOP_MESSAGES.invalidReply(next), true)
      const verdict = yield* control('verifying', task.toVerify(messages, text, needs, unmet), 3, readVerdict)
      if (!verdict) throw unusable('verifying')
      let issues = task.judge(verdict, needs, unmet)
      if (!issues.length && !verdict.blocked && needs.review) {
        const review = yield* control('reviewing', task.toReview(messages, text), 3, readVerdict)
        if (!review) throw unusable('reviewing')
        issues = review.issues
      }
      if (!issues.length && (await changed())) issues = [LOOP_MESSAGES.sourceChanged]
      if (issues.length) return yield* holdBack(task, text, issues)
      return verdict
    }

    /** The last answer of a turn that has used up its limits. Nobody verifies it, so it has to say itself what is open. */
    async function* close(task: Task<C>): AsyncGenerator<GatewayEvent, Pick<Reply, 'text' | 'providerState'>> {
      const outOfCalls = toolCalls > maxToolCalls
      task.state.hints = []
      let request = task.toClose(messages)
      for (let attempt = 1; ; attempt++) {
        const reply = yield* ask(request, true)
        const text = withoutEcho(reply.text)
        if (text.trim() && !reply.pending.length) return { text, ...(text === reply.text && { providerState: reply.providerState }) }
        if (attempt === 2 || rounds >= maxRounds) {
          if (outOfCalls) throw new LimitError('max_tool_calls', MSG.toolCallLimit(maxToolCalls))
          throw new LimitError('max_rounds', MSG.roundLimit(maxRounds))
        }
        request = say(request, LOOP_MESSAGES.closeAgain)
      }
    }

    /** Runs a failed check again after a change. True when the turn is over for now. */
    async function* recheck(task: Task<C>): AsyncGenerator<GatewayEvent, boolean> {
      if (toolCalls >= maxToolCalls) return false
      const proposal = await abortable(task.takeRecheck(signal), signal)
      return !!proposal && (yield* act([{ call: { id: `recheck_${crypto.randomUUID()}`, ...proposal } }], ''))
    }

    if (resumed) {
      const asked = messages.reduce((text, message) => (message.role === 'assistant' ? message.content : text), '')
      if (yield* settle(resumed.calls, asked)) return
      if (task && (yield* recheck(task))) return
    } else if (loop) {
      const prepared = yield* prepare(loop)
      if (typeof prepared === 'string') {
        yield* enter('clarifying')
        yield { type: 'text-delta', text: prepared, round: rounds }
        messages.push({ role: 'assistant', content: prepared })
        yield { type: 'done', text: prepared, messages, usage: usage ?? {}, outcome: 'blocked', evidence: [] }
        return
      }
      task = prepared
    }
    for (;;) {
      signal.throwIfAborted()
      let answer: { text: string; round: number; providerState?: ProviderState; quiet: boolean } | undefined
      if (task?.state.check) {
        // The check that the answer lacked has run. If it passed, the answer may stand as it is.
        const { draft, round } = task.state.check
        delete task.state.check
        const unmet = task.unmet()
        if (unmet.length) yield* holdBack(task, draft, unmet)
        else answer = { text: draft, round, quiet: true }
      }
      if (!answer) {
        yield* listen()
        if (loop && task?.state.added) yield* revise(loop, task, task.state.added)
        if (task) yield* enter('executing')
        if (maxInputTokens !== undefined) yield* shortenHistory(maxInputTokens)
        // Without a duty there is nothing to hold back, so the text may be read as it comes.
        const quiet = !!task?.requirements().verify
        // One request is left, and an answer would need a second one to be verified.
        if (task && (toolCalls > maxToolCalls || (quiet && rounds === maxRounds - 1))) {
          const { text, providerState } = yield* close(task)
          yield { type: 'text-delta', text, round: rounds }
          messages.push({ role: 'assistant', content: text, ...(providerState && { providerState }) })
          yield { type: 'done', text, messages, usage: usage ?? {}, outcome: 'unfinished', evidence: task.state.evidence }
          return
        }
        if (quiet) task?.warn(maxToolCalls - toolCalls, maxToolCalls, maxRounds - rounds, maxRounds)
        const request = task ? task.toWork(messages) : messages
        if (task) task.state.hints = []
        let reply: Reply
        try {
          reply = yield* ask(request, quiet)
        } catch (error) {
          if (!task || !quiet || !wasCut(error)) throw error
          yield* holdBack(task, '', [error.code === 'repetition' ? LOOP_MESSAGES.repetition : LOOP_MESSAGES.cutAnswer])
          continue
        }
        const { pending, providerState } = reply
        const text = quiet ? withoutEcho(reply.text) : reply.text
        if (pending.length) {
          if (quiet && text) yield { type: 'text-delta', text, round: rounds }
          if (rounds === maxRounds) throw new LimitError('max_rounds', MSG.roundLimit(maxRounds))
          if (yield* act(pending.map(toToolCall), text, providerState)) return
          if (task && (yield* recheck(task))) return
          continue
        }
        if (task && quiet && !text.trim()) {
          yield* holdBack(task, reply.text, [reply.text.trim() ? LOOP_MESSAGES.echoed : LOOP_MESSAGES.emptyAnswer])
          continue
        }
        answer = { text, round: rounds, quiet, ...(text === reply.text && providerState && { providerState }) }
      }
      const { text, round, quiet, providerState } = answer
      let outcome: 'verified' | 'blocked' | 'answered' = 'answered'
      let unproven: string[] = []
      if (task && quiet) {
        const proposal = task.proposeCheck(task.unmet())
        if (proposal) {
          if (!registry.has(proposal.name)) throw new TypeError(LOOP_MESSAGES.unknownCheck(proposal.name))
          const call = { id: `check_${crypto.randomUUID()}`, ...proposal }
          task.state.check = { callId: call.id, draft: text, round }
          if (yield* act([{ call }], '')) return
          continue
        }
        const verdict = yield* judge(task, text)
        if (!verdict) continue
        outcome = verdict.blocked ? 'blocked' : 'verified'
        if (!verdict.blocked) unproven = verdict.unproven
        yield { type: 'text-delta', text, round }
      }
      // Some providers refuse a history that holds an empty answer.
      if (text || providerState) messages.push({ role: 'assistant', content: text, ...(providerState && { providerState }) })
      yield {
        type: 'done',
        text,
        messages,
        usage: usage ?? {},
        ...(task && { outcome, evidence: task.state.evidence }),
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
