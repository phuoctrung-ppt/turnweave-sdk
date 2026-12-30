import type { ModelMessage, ToolCall } from '../contracts/model.ts'
import { check, type Limits } from '../config/limits.ts'
import { ConfigError } from '../config/schema.ts'
import { LOOP_MESSAGES as MSG } from '../messages/loop.ts'
import type { ToolResult } from '../tools/tool.ts'
import { KINDS, readContract, type Verdict } from './protocol.ts'
import type { EvidenceReport, Loop, LoopFacts, LoopState, Requirements, TaskContract, TaskKind } from './loop.ts'
import { criteriaOf, requirements, unmet, judge } from './verification.ts'
import { toWork, toVerify, toReview, say } from './requests.ts'
import { restless, disturb, outdate, readReport, record } from './evidence.ts'
import { withdraw, warn, reject } from './progress.ts'
export { answered, say, questionOf } from './requests.ts'

/** The phases and corrections need room, and the work is longer than a chat. */
export const LOOP_LIMITS = { maxRounds: 30, maxToolCalls: 100 } as const satisfies Limits

/** Rounds that must be left to take over a message: two for the contract, and some for the work. */
export const REVISION_ROUNDS = 4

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
    return requirements(this.state, this.loop, this.ctx, this.work, this.hasTools)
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
    return unmet(this.state, this.work, this.hasTools, { observation, check })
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
    if (!(await this.look(signal)) || before === undefined || restless(this.state)) return false
    return outdate(this.state)
  }

  /** A change from outside has cost an answer or a check. */
  disturb(): void {
    disturb(this.state)
  }

  private async look(signal: AbortSignal): Promise<boolean> {
    if (!this.loop.sourceVersion) return false
    const version: unknown = await this.loop.sourceVersion(this.ctx, signal)
    if (typeof version !== 'string') throw new TypeError(MSG.invalidVersion)
    const moved = this.state.source !== version
    this.state.source = version
    return moved
  }

  /** `fail` hears of a hook that threw. The call then counts as if there were no hook. */
  async record({ call, effect, result, durationMs }: FinishedCall, signal: AbortSignal, fail: (error: unknown) => void): Promise<void> {
    const moved = await this.look(signal)
    let shown: EvidenceReport = { kind: effect === 'write' ? 'change' : result.isError ? 'nothing' : 'observation' }
    try {
      shown = readReport(call.name, this.loop.evidence?.(structuredClone(call), { ...result }, this.ctx)) ?? shown
    } catch (error) {
      fail(error)
    }
    await record(this.state, call, effect, result, durationMs, moved, shown)
  }

  // ── Progress ──────────────────────────────────────────────

  /** Why this call is not run, because it has shown the same too often. The next attempt may run again, since a state can change late. */
  async withdraw(call: ToolCall): Promise<string | undefined> {
    return withdraw(this.state, call)
  }

  /** Says once that the limits of the turn come near, while there is still room to end the work well. */
  warn(calls: number, maxCalls: number, rounds: number, maxRounds: number): void {
    warn(this.state, calls, maxCalls, rounds, maxRounds)
  }

  /** Counts an answer that was not good enough. True when there were too many. */
  reject(draft: string, issues: readonly string[], messages: readonly ModelMessage[]): boolean {
    return reject(this.state, this.loop.maxRejections, draft, issues, messages)
  }

  // ── Judgement ─────────────────────────────────────────────

  /** Why the verdict does not let the answer pass. Empty when it does. */
  judge(verdict: Verdict, needs: Requirements, unmet: readonly string[]): string[] {
    return judge(this.state, verdict, needs, unmet)
  }

  private get criteria(): TaskContract['criteria'] {
    return criteriaOf(this.state)
  }

  // ── Requests ──────────────────────────────────────────────
  // What the loop says to the model stands only in the request. The conversation that the host saves stays free of it.

  toWork(messages: readonly ModelMessage[]): ModelMessage[] {
    return toWork(this.state, this.loop, this.requirements().verify, messages)
  }

  /** For the last answer of a turn that may not call tools any more. */
  toClose(messages: readonly ModelMessage[]): ModelMessage[] {
    return say(this.toWork(messages), MSG.close(this.unmet()))
  }

  toVerify(messages: readonly ModelMessage[], draft: string, needs: Requirements, unmet: readonly string[]): ModelMessage[] {
    return toVerify(this.state, this.loop, messages, draft, needs, unmet)
  }

  toReview(messages: readonly ModelMessage[], draft: string): ModelMessage[] {
    return toReview(this.state, this.loop, messages, draft)
  }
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
