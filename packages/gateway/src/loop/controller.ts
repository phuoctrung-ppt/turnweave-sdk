import { abortable } from '../agent/abortable.ts'
import { LimitError } from '../agent/limit-error.ts'
import type { GatewayEvent } from '../contracts/events.ts'
import { ProviderError, type ModelMessage } from '../contracts/model.ts'
import { AGENT_MESSAGES as MSG } from '../messages/agent.ts'
import { LOOP_MESSAGES } from '../messages/loop.ts'
import { answered, questionOf, say } from './requests.ts'
import { fallbackContract, readContract, readQuestions, readVerdict, smallTalkContract, withoutEcho, type Verdict as Judgement } from './protocol.ts'
import type { Loop, LoopPhase, TaskKind } from './loop.ts'
import { Task } from './task.ts'
import type { Reply } from '../runtime/model-request.ts'
import type { TurnState } from '../runtime/turn.ts'

/** The model wrote too much, or the same without end. */
const wasCut = (error: unknown): error is LimitError =>
  error instanceof LimitError && (error.code === 'max_output_tokens' || error.code === 'repetition')

export function loopController<C>(
  state: TurnState<C>,
  context: C,
  signal: AbortSignal,
  kinds: readonly TaskKind[],
  specs: readonly { name: string }[],
  limits: { maxRounds: number; maxToolCalls: number; maxInputTokens?: number },
  ask: (request: ModelMessage[], quiet: boolean) => AsyncGenerator<GatewayEvent, Reply>,
  shortenHistory: (max: number) => AsyncGenerator<GatewayEvent>,
  act: (
    calls: { call: { id: string; name: string; arguments: Record<string, unknown> }; invalid?: string }[],
    text: string,
  ) => AsyncGenerator<GatewayEvent, boolean>,
) {
  const { maxRounds, maxToolCalls, maxInputTokens } = limits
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
    clarify: boolean,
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
    const clarify = loop.clarify !== false
    const question = questionOf(state.messages)
    let contract = smallTalkContract(question)
    let fallback = false
    if (!contract) {
      if (maxInputTokens !== undefined) yield* shortenHistory(maxInputTokens)
      const names = specs.map(({ name }) => name)
      const request = say(state.messages, LOOP_MESSAGES.prepare(kinds, names, clarify, loop.guidance?.preparing))
      const reply = yield* control(
        'preparing',
        request,
        2,
        text => {
          const questions = clarify ? readQuestions(text) : undefined
          return questions ?? readContract(text, kinds)
        },
        clarify,
      )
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
      const request = say(state.messages, LOOP_MESSAGES.revise(task.state.contract, added, kinds, names, loop.guidance?.preparing))
      task.revise(yield* control('preparing', request, 2, text => readContract(text, kinds), loop.clarify !== false))
      yield { type: 'contract', contract: structuredClone(task.state.contract) }
    }
    delete task.state.added
  }

  function* holdBack(task: Task<C>, text: string, issues: string[]): Generator<GatewayEvent> {
    yield { type: 'held-back', text, issues }
    if (task.reject(text, issues, state.messages)) throw new LimitError('no_progress', MSG.noProgress(task.state.rejections))
  }

  /** Decides on an answer that nobody has seen. Undefined when it is held back. */
  async function* judge(task: Task<C>, text: string, loop: Loop<C> | undefined): AsyncGenerator<GatewayEvent, Judgement | undefined> {
    const changed = async () => {
      const moved = await abortable(task.sourceChanged(signal), signal)
      if (moved) task.disturb()
      return moved
    }
    if (await changed()) return yield* holdBack(task, text, [LOOP_MESSAGES.sourceChanged])
    const needs = task.requirements()
    const unmet = task.unmet(needs)
    const unusable = (next: LoopPhase) => new ProviderError('invalid_stream', LOOP_MESSAGES.invalidReply(next), true)
    const verdict = yield* control('verifying', task.toVerify(state.messages, text, needs, unmet), 3, readVerdict, loop?.clarify !== false)
    if (!verdict) throw unusable('verifying')
    let issues = task.judge(verdict, needs, unmet)
    if (!issues.length && !verdict.blocked && needs.review) {
      const review = yield* control('reviewing', task.toReview(state.messages, text), 3, readVerdict, loop?.clarify !== false)
      if (!review) throw unusable('reviewing')
      issues = review.issues
    }
    if (!issues.length && (await changed())) issues = [LOOP_MESSAGES.sourceChanged]
    if (issues.length) return yield* holdBack(task, text, issues)
    return verdict
  }

  /** The last answer of a turn that has used up its limits. Nobody verifies it, so it has to say itself what is open. */
  async function* close(task: Task<C>): AsyncGenerator<GatewayEvent, Pick<Reply, 'text' | 'providerState'>> {
    const outOfCalls = state.toolCalls > maxToolCalls
    task.state.hints = []
    let request = task.toClose(state.messages)
    for (let attempt = 1; ; attempt++) {
      const reply = yield* ask(request, true)
      const text = withoutEcho(reply.text)
      if (text.trim() && !reply.pending.length) return { text, ...(text === reply.text && { providerState: reply.providerState }) }
      if (attempt === 2 || state.rounds >= maxRounds) {
        if (outOfCalls) throw new LimitError('max_tool_calls', MSG.toolCallLimit(maxToolCalls))
        throw new LimitError('max_rounds', MSG.roundLimit(maxRounds))
      }
      request = say(request, LOOP_MESSAGES.closeAgain)
    }
  }

  /** Runs a failed check again after a change. True when the turn is over for now. */
  async function* recheck(task: Task<C>): AsyncGenerator<GatewayEvent, boolean> {
    if (state.toolCalls >= maxToolCalls) return false
    const proposal = await abortable(task.takeRecheck(signal), signal)
    return !!proposal && (yield* act([{ call: { id: `recheck_${crypto.randomUUID()}`, ...proposal } }], ''))
  }

  return { enter, prepare, revise, holdBack, judge, close, recheck }
}
