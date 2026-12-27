import type { ModelMessage, ToolCall } from '../contracts/model.ts'
import { check, type Limits } from '../config/limits.ts'
import { ConfigError } from '../config/schema.ts'
import { LOOP_MESSAGES as MSG } from '../messages/loop.ts'
import type { ToolResult } from '../tools/tool.ts'
import { KINDS, readContract, type Verdict } from './protocol.ts'
import type { EvidenceReport, Loop, LoopFacts, LoopState, Requirements, TaskContract, TaskKind } from './loop.ts'

/** The phases and corrections need room, and the work is longer than a chat. */
export const LOOP_LIMITS = { maxRounds: 30, maxToolCalls: 100 } as const satisfies Limits

/** Rounds that must be left to take over a message: two for the contract, and some for the work. */
export const REVISION_ROUNDS = 4

const DUTIES = ['verify', 'observation', 'check', 'review'] as const satisfies readonly (keyof Requirements)[]
const EXCERPT = 300
/** Of the evidence that is older than the last `RECENT` calls, the verification gets less. The full results stand in the conversation. */
const RECENT = 40
const SHORT = 80
/** With this part of a limit left, the model hears of it. */
const LOW = 0.2
/** The same result this often is worth a remark, and then the call is refused once. */
const REPEATING = 3
const WITHDRAWN = 5
const WANDERING = 12
/** After as many disturbances from outside there is no point in waiting for quiet. */
const RESTLESS = 2
/** The model decides whether a slower check is worth the wait. */
const QUICK_MS = 30_000

/** The kinds of task a loop knows. Throws for options that cannot work. */
export function resolveKinds<C>(loop: Loop<C>): readonly TaskKind[] {
  if (loop.maxRejections !== undefined) check('loop.maxRejections', loop.maxRejections, 1)
  const kinds = [...KINDS]
  for (const { name, description, work } of loop.kinds ?? []) {
    if (!name?.trim() || !description?.trim()) throw new ConfigError(MSG.invalidKind)
    if (kinds.some(kind => kind.name === name)) throw new ConfigError(MSG.kindTaken(name))
    kinds.push({ name, description, ...(work && { work }) })
  }
  return kinds
}

/** A call that came to an end, as it ran. */
export interface FinishedCall {
  call: ToolCall
  effect: 'read' | 'write'
  result: ToolResult
  durationMs?: number
}

/**
 * What one turn has to show for its answer, and the only place that decides whether the answer may be shown: a verdict of the model never makes
 * up for evidence that is missing or out of date. All it knows stands in `state`, as plain JSON.
 */
export class Task<C> {
  constructor(
    readonly state: LoopState,
    private readonly loop: Loop<C>,
    private readonly kinds: readonly TaskKind[],
    private readonly ctx: C,
    private readonly hasTools: boolean,
  ) {}

  static start<C>(contract: TaskContract, fallback: boolean, ...rest: [Loop<C>, readonly TaskKind[], C, boolean]): Task<C> {
    const state = { contract, ...(fallback && { fallback }), changed: false, evidence: [], repeats: {}, sinceChange: 0, hints: [], rejections: 0 }
    return new Task<C>(state, ...rest)
  }

  get facts(): LoopFacts {
    return structuredClone({ changed: this.state.changed, evidence: this.state.evidence })
  }

  private get work(): TaskKind['work'] {
    const { contract, fallback } = this.state
    return fallback ? undefined : this.kinds.find(({ name }) => name === contract.taskKind)?.work
  }

  requirements(): Requirements {
    const { contract, fallback, changed, evidence } = this.state
    const asked = this.loop.requirements?.(structuredClone(contract), this.facts, this.ctx) ?? {}
    if (typeof asked !== 'object' || DUTIES.some(duty => !['undefined', 'boolean'].includes(typeof asked[duty])))
      throw new TypeError(MSG.invalidRequirements)
    const { check = false, review = false } = asked
    const observation = asked.observation === true || (this.work === 'observe' && this.hasTools)
    const verify = asked.verify === true || observation || check || review || changed || evidence.length > 0 || !!this.work || !!fallback
    return { verify, observation, check, review }
  }

  /** The user has written something while the work was under way. */
  add(message: string): void {
    const { state } = this
    state.added = [...(state.added ?? []), message]
    state.rejections = 0
  }

  /** Without a new contract, the old one also asks for what the user has added. */
  revise(contract: TaskContract | undefined): void {
    const { state } = this
    if (contract) {
      delete state.fallback
      state.contract = contract
      return
    }
    const criteria = [...this.criteria]
    for (const text of state.added ?? []) {
      let number = criteria.length + 1
      while (criteria.some(({ id }) => id === `added${number}`)) number++
      criteria.push({ id: `added${number}`, text })
    }
    // Nobody knows what kind of work it is now, so the answer has to be verified in any case.
    state.fallback = true
    state.contract = { ...state.contract, criteria }
  }

  /** What the answer lacks, whatever it says. */
  unmet({ observation, check } = this.requirements()): string[] {
    const { evidence, changed } = this.state
    const checks = evidence.filter(({ kind }) => kind === 'check')
    const issues: string[] = []
    if (check) {
      if (!checks.length) issues.push(MSG.missingCheck)
      for (const { name, passed } of checks) if (!passed) issues.push(MSG.failedCheck(name!))
    } else if (observation && !evidence.some(({ kind, outdated }) => kind !== 'change' && !outdated)) issues.push(MSG.missingObservation)
    // Once a tool has run, a judge can tell from its result what was done.
    if (this.work === 'change' && this.hasTools && !changed && !evidence.length) issues.push(MSG.changeNeedsTools)
    return issues
  }

  /** A check to run for an answer that lacks nothing else. */
  proposeCheck(unmet: readonly string[]): { name: string; arguments: Record<string, unknown> } | undefined {
    if (unmet.length !== 1 || unmet[0] !== MSG.missingCheck || this.state.checkProposed) return undefined
    this.state.checkProposed = true
    return structuredClone(this.loop.missingCheck?.(this.facts, this.ctx))
  }

  /** The failed check to run again now that something has changed. Each failure is taken once. */
  async takeRecheck(signal: AbortSignal): Promise<{ name: string; arguments: Record<string, unknown> } | undefined> {
    const { lastCheck, check: running } = this.state
    if (!this.loop.recheck || running || !lastCheck?.outdated) return undefined
    delete this.state.lastCheck
    if (lastCheck.passed || lastCheck.durationMs === undefined || lastCheck.durationMs > QUICK_MS) return undefined
    const call = { name: lastCheck.tool, arguments: lastCheck.arguments }
    return (await this.loop.recheck(structuredClone({ id: 'recheck', ...call }), this.ctx, signal)) === true ? call : undefined
  }

  // ── Evidence ──────────────────────────────────────────────

  /** Reads the state of the source. True when someone else changed it since the last look, and something rested on it. */
  async sourceChanged(signal: AbortSignal): Promise<boolean> {
    const before = this.state.source
    if (!(await this.look(signal)) || before === undefined || this.restless) return false
    return this.outdate()
  }

  private get restless(): boolean {
    return (this.state.disturbed ?? 0) >= RESTLESS
  }

  /** A change from outside has cost an answer or a check. */
  disturb(): void {
    this.state.disturbed = (this.state.disturbed ?? 0) + 1
  }

  private async look(signal: AbortSignal): Promise<boolean> {
    if (!this.loop.sourceVersion) return false
    const version: unknown = await this.loop.sourceVersion(this.ctx, signal)
    if (typeof version !== 'string') throw new TypeError(MSG.invalidVersion)
    const moved = this.state.source !== version
    this.state.source = version
    return moved
  }

  /**
   * What the turn itself changed stays true. A lookup still shows what was there before, which an answer may need: the total of an order that
   * is refunded by now. A check says nothing any more. True when something was current until now.
   */
  private outdate(): boolean {
    const { state } = this
    const current = state.evidence.some(({ kind, outdated }) => kind !== 'change' && !outdated)
    state.evidence = state.evidence
      .filter(({ kind }) => kind !== 'check')
      .map(item => (item.kind === 'observation' ? { ...item, outdated: true } : item))
    state.repeats = {}
    delete state.checkProposed
    return current
  }

  /** `fail` hears of a hook that threw. The call then counts as if there were no hook. */
  async record({ call, effect, result, durationMs }: FinishedCall, signal: AbortSignal, fail: (error: unknown) => void): Promise<void> {
    const { state } = this
    let moved = await this.look(signal)
    let shown: EvidenceReport = { kind: effect === 'write' ? 'change' : result.isError ? 'nothing' : 'observation' }
    try {
      shown = readReport(call.name, this.loop.evidence?.(structuredClone(call), { ...result }, this.ctx)) ?? shown
    } catch (error) {
      fail(error)
    }
    // A command that changes something is still taken for a change.
    if (moved && (effect === 'read' || shown.kind === 'check')) {
      if (this.restless) moved = false
      else if (shown.kind !== 'nothing') this.disturb()
    }
    // Whoever changed it, nobody can tell which state the call has seen.
    if (moved) shown = { kind: effect === 'write' ? 'change' : 'nothing' }
    if (moved || shown.kind === 'change') this.outdate()
    const { lastCheck } = state
    if (shown.kind === 'check') {
      const { name: tool, arguments: input } = structuredClone(call)
      state.lastCheck = { tool, arguments: input, passed: shown.passed && !result.isError, ...(durationMs !== undefined && { durationMs }) }
    } else if (lastCheck && (await signature(call)) === (await signature({ id: '', name: lastCheck.tool, arguments: lastCheck.arguments }))) {
      // It did not come to a result this time, or changed something itself.
      delete state.lastCheck
    } else if (lastCheck && shown.kind === 'change') lastCheck.outdated = true

    if (shown.kind === 'change') {
      state.changed = true
      state.sinceChange = 0
      state.rejections = 0
      state.hints = []
    } else await this.countRepeat(call, result)
    if (shown.kind === 'nothing') return
    if (shown.kind === 'check') {
      const { name } = shown
      state.evidence = state.evidence.filter(known => known.name !== name)
    }
    state.evidence.push({
      callId: call.id,
      tool: call.name,
      kind: shown.kind,
      input: JSON.stringify(call.arguments).slice(0, EXCERPT),
      result: result.content.slice(0, EXCERPT),
      ...(shown.kind === 'check' && { name: shown.name, passed: shown.passed && !result.isError }),
    })
  }

  // ── Progress ──────────────────────────────────────────────

  /** Why this call is not run, because it has shown the same too often. The next attempt may run again, since a state can change late. */
  async withdraw(call: ToolCall): Promise<string | undefined> {
    const known = this.state.repeats[await signature(call)]
    if (!known || known.count < WITHDRAWN) return undefined
    known.count = REPEATING - 1
    return MSG.withdrawn(call.name)
  }

  private async countRepeat(call: ToolCall, { content }: ToolResult): Promise<void> {
    const { state } = this
    const key = await signature(call)
    const result = await hash(content)
    // Work goes on, so the answers held back before do not count any more.
    if (!state.repeats[key]) state.rejections = 0
    const count = state.repeats[key]?.result === result ? state.repeats[key].count + 1 : 1
    state.repeats[key] = { result, count }
    if (count >= REPEATING) this.hint(MSG.repeating(call.name, count))
    if (++state.sinceChange % WANDERING === 0) this.hint(MSG.wandering(state.sinceChange))
  }

  /** Says once that the limits of the turn come near, while there is still room to end the work well. */
  warn(calls: number, maxCalls: number, rounds: number, maxRounds: number): void {
    if (this.state.warned || (calls > maxCalls * LOW && rounds > maxRounds * LOW)) return
    this.state.warned = true
    this.hint(MSG.nearLimit(calls, rounds))
  }

  private hint(text: string): void {
    if (!this.state.hints.includes(text)) this.state.hints.push(text)
  }

  /** Counts an answer that was not good enough. True when there were too many. */
  reject(draft: string, issues: readonly string[], messages: readonly ModelMessage[]): boolean {
    const ran = messages.filter(message => message.role === 'tool').at(-1)
    this.state.feedback = { draft, issues: [...issues], ...(ran && { after: ran.toolCallId }) }
    return ++this.state.rejections >= (this.loop.maxRejections ?? 3)
  }

  // ── Judgement ─────────────────────────────────────────────

  /** Why the verdict does not let the answer pass. Empty when it does. */
  judge(verdict: Verdict, needs: Requirements, unmet: readonly string[]): string[] {
    if (!verdict.passed) return [...unmet, ...verdict.issues]
    if (verdict.blocked) return []
    if (unmet.length) return [...unmet, MSG.notBlocked]
    const issues: string[] = []
    const criteria = this.criteria.map(({ id }) => id)
    // With a single criterion there is no doubt which one was meant.
    const named = criteria.length === 1 && !verdict.criterionIds.length ? criteria : verdict.criterionIds
    if (named.some(id => !criteria.includes(id))) issues.push(MSG.unknownCriteria)
    const open = criteria.filter(id => !named.includes(id))
    if (open.length) issues.push(MSG.uncoveredCriteria(open))
    const { evidence } = this.state
    const cited = verdict.evidenceIds.map(id => evidence.find(({ callId }, index) => id === callId || id.toUpperCase() === `E${index + 1}`))
    if (cited.includes(undefined)) issues.push(MSG.unknownEvidence)
    else if (evidence.length && !cited.length) issues.push(MSG.noEvidence)
    else if (cited.length && cited.every(item => item!.outdated)) issues.push(MSG.onlyOutdated)
    else if (needs.observation && cited.every(item => item!.kind === 'change' || item!.outdated)) issues.push(MSG.noLookup)
    return issues
  }

  private get criteria(): TaskContract['criteria'] {
    const { criteria, goal } = this.state.contract
    return criteria.length ? criteria : [{ id: 'goal', text: goal }]
  }

  // ── Requests ──────────────────────────────────────────────
  // What the loop says to the model stands only in the request. The conversation that the host saves stays free of it.

  toWork(messages: readonly ModelMessage[]): ModelMessage[] {
    const { contract, feedback, hints } = this.state
    if (!this.requirements().verify) return [...messages]
    const contractText = MSG.execute({ ...contract, criteria: this.criteria }, this.loop.guidance?.executing)
    const last = messages.reduce((found, message, index) => (isQuestion(message) ? index : found), -1)
    let request = messages.map((message, index) => (index === last ? { ...message, content: `${message.content}\n\n${contractText}` } : message))
    if (last < 0) request = say(request, contractText)
    if (feedback) {
      // Where it was said, with the work since then behind it. At the end of every request the model would follow it again and again.
      const ran = request.findIndex((message, index) => index > last && message.role === 'tool' && message.toolCallId === feedback.after)
      const at = (ran < 0 ? Math.max(last, 0) : ran) + 1
      request = [...say(request.slice(0, at), MSG.heldBack(feedback.draft, feedback.issues)), ...request.slice(at)]
      if (request.at(-1)?.role === 'tool') request = say(request, MSG.goOn)
    }
    return hints.length ? say(request, MSG.reminder(hints)) : request
  }

  /** For the last answer of a turn that may not call tools any more. */
  toClose(messages: readonly ModelMessage[]): ModelMessage[] {
    return say(this.toWork(messages), MSG.close(this.unmet()))
  }

  toVerify(messages: readonly ModelMessage[], draft: string, needs: Requirements, unmet: readonly string[]): ModelMessage[] {
    const { length } = this.state.evidence
    const evidence = this.state.evidence.map(({ callId, ...item }, index) => {
      const shorter = index < length - RECENT && { input: item.input.slice(0, SHORT), result: item.result.slice(0, SHORT) }
      return { id: `E${index + 1}`, call: callId, ...item, ...shorter }
    })
    const contract = { ...this.state.contract, criteria: this.criteria }
    return say(answered(messages, draft), MSG.verify({ contract, needs, evidence, unmet }, this.loop.guidance?.verifying))
  }

  toReview(messages: readonly ModelMessage[], draft: string): ModelMessage[] {
    return say(answered(messages, draft), MSG.review({ ...this.state.contract, criteria: this.criteria }, this.loop.guidance?.reviewing))
  }
}

export const answered = (messages: readonly ModelMessage[], content: string): ModelMessage[] =>
  content.trim() ? [...messages, { role: 'assistant', content }] : [...messages]

/** Some servers insist that user and assistant take turns. */
export function say(messages: readonly ModelMessage[], content: string): ModelMessage[] {
  const last = messages.at(-1)
  if (last?.role !== 'user') return [...messages, { role: 'user', content }]
  return [...messages.slice(0, -1), { ...last, content: `${last.content}\n\n${content}` }]
}

const isQuestion = (message: ModelMessage) => message.role === 'user' && !message.internal

/** What the user asked last. */
export const questionOf = (messages: readonly ModelMessage[]): string => messages.filter(isQuestion).at(-1)?.content ?? ''

function readReport(tool: string, report: EvidenceReport | undefined): EvidenceReport | undefined {
  if (report === undefined) return undefined
  if (['observation', 'change', 'nothing'].includes(report?.kind)) return { kind: report.kind } as EvidenceReport
  if (report?.kind === 'check' && typeof report.name === 'string' && report.name.trim() && typeof report.passed === 'boolean') return report
  throw new TypeError(MSG.invalidEvidence(tool))
}

/** The same for the same arguments in any order. */
function signature({ name, arguments: input }: ToolCall): Promise<string> {
  const sorted = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(sorted)
    if (typeof value !== 'object' || value === null) return value
    return Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, item]) => [key, sorted(item)])
  }
  return hash(JSON.stringify([name, sorted(input)]))
}

async function hash(text: string): Promise<string> {
  return Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))
    .toString('base64url')
    .slice(0, 22)
}

/** Whether a state that came back from the host can be used. */
export function isLoopState(state: LoopState, kinds: readonly TaskKind[]): boolean {
  const { contract, evidence, repeats, hints, changed, sinceChange, rejections, check: running, lastCheck } = state
  const known = readContract(JSON.stringify(contract), kinds)
  const evident = Array.isArray(evidence) && evidence.every(item => ['observation', 'change', 'check'].includes(item?.kind) && !!item.callId)
  const counted = [sinceChange, rejections].every(count => Number.isSafeInteger(count) && count >= 0)
  const listed = state.added === undefined || (Array.isArray(state.added) && state.added.every(text => typeof text === 'string'))
  const waiting = running === undefined || (typeof running.draft === 'string' && typeof running.callId === 'string')
  const checked = lastCheck === undefined || (typeof lastCheck.tool === 'string' && !!lastCheck.arguments && typeof lastCheck.arguments === 'object')
  return (
    !!known &&
    checked &&
    evident &&
    counted &&
    waiting &&
    listed &&
    typeof changed === 'boolean' &&
    typeof repeats === 'object' &&
    !!repeats &&
    Array.isArray(hints)
  )
}
