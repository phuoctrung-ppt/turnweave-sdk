import { createHash } from 'node:crypto'
import type { ToolCall } from '../contracts/model.js'
import type { PolicyMode, ToolEffect } from '../policy/engine.js'
import { resolve } from 'node:path'
import type { WorkspaceSnapshot } from '../workspace/evidence-tracker.js'
import { checkCommandKey } from './check-command.js'
import { hashToolSignature } from './loop-state.js'
import { isEligibleCheckCommand } from '../verification/command-eligibility.js'

export function toolSignature(call: ToolCall): string {
  const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
    : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) => [key, canonical(child)])) : value
  return `${call.name}:${JSON.stringify(canonical(call.arguments))}`
}

/** Fixed-size identity for repetition tracking; arguments can be arbitrarily large. */
export function toolSignatureHash(call: ToolCall): string {
  return hashToolSignature(toolSignature(call))
}

interface RequestRecovery {
  readonly hint: string
  readonly restricted: boolean
  readonly blockedTools: ReadonlySet<string>
  reject(call: ToolCall): { success: false; content: string } | undefined
}

export type CheckDecision =
  | { kind: 'execute' }
  | { kind: 'replay'; sourceToolCallId: string; success: boolean; content: string }
  | { kind: 'blocked'; message: string }

export interface CheckResultOutcome {
  success: boolean
  content: string
  completionUnknown?: boolean
}

interface CachedCheckResult {
  key: string
  fingerprint: string
  revision: number
  sourceToolCallId: string
  success?: boolean
  content?: string
  unavailable?: 'missing' | 'too large' | 'unknown completion'
  replayed: boolean
}

const MAX_CACHED_CHECK_RESULTS = 16
const MAX_CHECK_OUTPUT_BYTES = 16 * 1024

function getWorkspaceFingerprint(workspace: WorkspaceSnapshot): string {
  return createHash('sha256').update(workspace.root)
    .update(JSON.stringify([...workspace.files].sort(([a], [b]) => a.localeCompare(b))))
    .digest('hex')
}

function getCheckKey(call: ToolCall, workspace: WorkspaceSnapshot): string | undefined {
  if (call.name !== 'run_command' || typeof call.arguments.command !== 'string') return undefined
  const command = checkCommandKey(call.arguments.command)
  if (!command) return undefined
  return JSON.stringify([resolve(workspace.root, typeof call.arguments.cwd === 'string' ? call.arguments.cwd : '.'), command])
}

export interface ProgressSnapshot {
  observations: Array<[string, number]>; observationStreak: number; searched: boolean
  pending: string[]; blockedTools: string[]; blockedCalls: string[]
  checks?: {
    fingerprint: string
    revision?: number
    attempts: Array<[string, number]>
    unfiltered?: string[]
    recorded?: string[]
    results?: CachedCheckResult[]
  }
}

/** Turn-local recovery: never resets hard quotas, runs tools, or authorizes writes. */
export class TurnProgress {
  private readonly observations = new Map<string, number>()
  private observationStreak = 0
  private searched = false
  private pending = new Set<string>()
  private blockedTools = new Set<string>()
  private blockedCalls = new Set<string>()
  private checkFingerprint = ''
  private checkRevision?: number
  private checkAttempts = new Map<string, number>()
  private unfilteredChecks = new Set<string>()
  private recordedChecks = new Set<string>()
  private cachedCheckResults = new Map<string, CachedCheckResult>()

  snapshot(): ProgressSnapshot {
    return { observations: [...this.observations], observationStreak: this.observationStreak, searched: this.searched,
      pending: [...this.pending], blockedTools: [...this.blockedTools], blockedCalls: [...this.blockedCalls],
      checks: { fingerprint: this.checkFingerprint, revision: this.checkRevision, attempts: [...this.checkAttempts],
        unfiltered: [...this.unfilteredChecks], recorded: [...this.recordedChecks],
        results: [...this.cachedCheckResults.values()].map(result => ({ ...result })) } }
  }
  restore(saved: ProgressSnapshot): void {
    this.observations.clear(); saved.observations.forEach(([key, count]) => this.observations.set(key, count))
    this.observationStreak = saved.observationStreak; this.searched = saved.searched
    this.pending = new Set(saved.pending); this.blockedTools = new Set(saved.blockedTools); this.blockedCalls = new Set(saved.blockedCalls)
    this.checkFingerprint = saved.checks?.fingerprint ?? ''
    this.checkRevision = saved.checks?.revision
    this.checkAttempts = new Map(saved.checks?.attempts ?? [])
    this.unfilteredChecks = new Set(saved.checks?.unfiltered ?? [])
    this.recordedChecks = new Set(saved.checks?.recorded ?? [])
    this.cachedCheckResults = new Map((saved.checks?.results ?? []).map(result => [result.key, { ...result }]))
  }

  /** Reserve real check executions after policy/approval. Output timing, failure,
   * read-only detours and transient recovery resets do not buy more attempts. */
  reserveCheck(call: ToolCall, workspace: WorkspaceSnapshot, revision: number): CheckDecision {
    const key = getCheckKey(call, workspace)
    if (!key || typeof call.arguments.command !== 'string') return { kind: 'execute' }

    const fingerprint = getWorkspaceFingerprint(workspace)
    if (fingerprint !== this.checkFingerprint || revision !== this.checkRevision) {
      this.checkFingerprint = fingerprint
      this.checkRevision = revision
      this.checkAttempts.clear()
      this.unfilteredChecks.clear()
      this.recordedChecks.clear()
      this.cachedCheckResults.clear()
    }

    const attempts = this.checkAttempts.get(key) ?? 0
    const cached = this.cachedCheckResults.get(key)
    const unfiltered = isEligibleCheckCommand(call.arguments.command)
    const hint = '[Loop recovery] This verification command has already run with unchanged workspace inputs. Reuse a captured eligible result when available; do not rerun it by changing tail/grep/head, timeout or npm run syntax. Inspect the specific failure, write the focused regression test and implement the next justified change, or report concrete findings/blockers. A different focused check remains available.'

    if (cached && cached.fingerprint === fingerprint && cached.revision === revision) {
      if (!unfiltered) {
        this.pending.add(hint)
        return { kind: 'blocked', message: `${hint} This call was not executed; only the same unfiltered verification command can reuse the captured result.` }
      }
      if (cached.unavailable) {
        this.pending.add(hint)
        return { kind: 'blocked', message: `${hint} This call was not executed; the prior result is ${cached.unavailable}.` }
      }
      if (cached.replayed) {
        this.pending.add(hint)
        return { kind: 'blocked', message: `${hint} This call was not executed; its historical result was already replayed once.` }
      }
      cached.replayed = true
      return { kind: 'replay', sourceToolCallId: cached.sourceToolCallId, success: cached.success!, content: cached.content! }
    }

    // If a completed attempt is recorded but its output was lost from the
    // bounded snapshot cache, never execute again or fabricate a result.
    if (this.recordedChecks.has(key) && !cached) {
      this.pending.add(hint)
      return { kind: 'blocked', message: `${hint} This call was not executed; the prior result is unavailable because its cache entry is missing.` }
    }

    // Pipelines cannot certify completion. Preserve two real attempts and
    // allow an unfiltered attempt after filtered-only output.
    const evidenceAttempt = unfiltered && !this.unfilteredChecks.has(key)
    if (attempts >= 2 && !evidenceAttempt) {
      this.pending.add(hint)
      return { kind: 'blocked', message: `${hint} This call was not executed; no usable prior result is available.` }
    }
    this.checkAttempts.set(key, attempts + 1)
    if (unfiltered) this.unfilteredChecks.add(key)
    if (attempts === 1) this.pending.add(hint)
    return { kind: 'execute' }
  }

  recordCheckResult(call: ToolCall, workspace: WorkspaceSnapshot, revision: number, toolCallId: string, outcome: CheckResultOutcome): void {
    if (call.name !== 'run_command' || typeof call.arguments.command !== 'string' || !isEligibleCheckCommand(call.arguments.command)) return
    const key = getCheckKey(call, workspace)
    const fingerprint = getWorkspaceFingerprint(workspace)
    if (!key || fingerprint !== this.checkFingerprint || revision !== this.checkRevision) return

    const outputBytes = Buffer.byteLength(outcome.content, 'utf8')
    const result: CachedCheckResult = {
      key, fingerprint, revision, sourceToolCallId: toolCallId, replayed: false,
      ...(outcome.completionUnknown ? { unavailable: 'unknown completion' as const }
        : outputBytes === 0 ? { unavailable: 'missing' as const }
          : outputBytes > MAX_CHECK_OUTPUT_BYTES ? { unavailable: 'too large' as const }
            : { success: outcome.success, content: outcome.content }),
    }

    this.recordedChecks.add(key)
    this.cachedCheckResults.delete(key)
    this.cachedCheckResults.set(key, result)
    if (this.cachedCheckResults.size > MAX_CACHED_CHECK_RESULTS) {
      const oldestKey = this.cachedCheckResults.keys().next().value as string | undefined
      if (oldestKey !== undefined) this.cachedCheckResults.delete(oldestKey)
    }
  }
  clearRecovery(): void {
    this.observations.clear()
    this.observationStreak = 0
    this.pending.clear()
    this.blockedTools.clear()
    this.blockedCalls.clear()
  }

  /** Detach all request restrictions together, before any tool in its batch runs. */
  takeRecovery(mode: PolicyMode, semanticAvailable: boolean): RequestRecovery {
    const blockedTools = this.takeBlockedTools()
    const blockedCalls = this.takeBlockedCalls()
    return {
      hint: this.takeHint(mode, semanticAvailable),
      restricted: blockedTools.size > 0 || blockedCalls.size > 0,
      blockedTools,
      reject: (call) => {
        // Check the detached sets; a write can only clear future restrictions.
        // Re-arm ignored restrictions on the turn, never on this snapshot.
        if (blockedTools.has(call.name))
          return { success: false, content: this.rejectBlockedTool(call.name) }
        if (blockedCalls.has(toolSignature(call)))
          return { success: false, content: this.rejectBlockedCall(call) }
        return undefined
      },
    }
  }

  /** Exact calls only: alternative search queries and shell commands stay usable. */
  takeBlockedCalls(): Set<string> {
    const blocked = this.blockedCalls
    this.blockedCalls = new Set()
    return blocked
  }

  rejectBlockedCall(call: ToolCall): string {
    this.withdrawCall(call)
    return `[Loop recovery] This repeated ${call.name} call is temporarily unavailable and was not executed. Reuse its previous result, choose different arguments to answer a specific missing fact, or finish the requested analysis. No result was replayed. A different step permits a fresh attempt; ignored restrictions still consume hard quotas.`
  }

  private withdrawCall(call: ToolCall): void {
    const signature = toolSignature(call)
    this.blockedCalls.add(signature)
    this.pending.add(
      `[Loop recovery] This exact call is temporarily unavailable for the next tool-selection step: ${signature.slice(0, 1000)}. Other arguments remain available under the usual policy/approval. Do not repeat this call; reuse its result or choose a concrete next step.`,
    )
  }

  /** Withdraw a stalled reader for one provider step, not for the whole turn. */
  takeBlockedTools(): Set<string> {
    const blocked = this.blockedTools
    this.blockedTools = new Set()
    return blocked
  }

  rejectBlockedTool(name: string): string {
    this.withdrawReader(name)
    return `[Loop recovery] ${name} is temporarily unavailable for this recovery step. This call was not executed. Reuse the previous read results and choose a different available tool to answer a specific missing fact, implement/verify the requested change when justified, or provide the requested analysis. The reader returns after this step; repeating an unavailable call keeps recovery active and still consumes hard quotas.`
  }

  private withdrawReader(name: string): void {
    this.blockedTools.add(name)
    this.pending.add(
      `[Loop recovery] ${name} is temporarily unavailable for the next tool-selection step because repeated reads made no progress. Choose from the supplied tools using evidence already returned. It will be available again after this step. Do not reissue unavailable calls.`,
    )
  }

  observe(call: ToolCall, effect: ToolEffect | undefined, outcome: { success: boolean; content: string; images?: ReadonlyArray<{ sha256: string }> }): void {
    if (effect !== 'read' && effect !== 'execute') {
      // Policy effects do not prove workspace progress. A successful grep or
      // status command must not erase repeat evidence.
      if (effect === 'write' && outcome.success) {
        this.observations.clear()
        this.observationStreak = 0
        this.pending.clear()
        this.blockedTools.clear()
        this.blockedCalls.clear()
      }
      return
    }
    this.observationStreak++
    if (call.name === 'semantic_search' && outcome.success) this.searched = true
    if (outcome.success) {
      // read_file output identifies the actual path, returned range and full-file
      // hash. Equivalent requests (omitted defaults, a larger limit at EOF) must
      // count together, while new ranges/revisions remain independent.
      const identity = call.name === 'read_file' ? call.name : toolSignature(call)
      const key = createHash('sha256').update(identity).update('\0').update(outcome.content).update(outcome.images?.map(image => image.sha256).join() ?? '').digest('hex')
      const count = (this.observations.get(key) ?? 0) + 1
      this.observations.set(key, count)
      if (count === 3)
        this.pending.add(
          `[Loop recovery] ${call.name} has returned identical data 3 times, including nonconsecutive calls. Reuse the observed result; do not repeat the same call without a specific reason such as an external change. Change the query/range only to answer a named missing fact.`,
        )
      if (call.name === 'read_file' && count >= 3) this.withdrawReader(call.name)
      // Keep alternative commands/queries usable; other polling tools remain
      // advisory-only, since unchanged status can be legitimate.
      else if (count >= 3 && (effect === 'execute' || ['search_code', 'semantic_search', 'glob_files'].includes(call.name)))
        this.withdrawCall(call)
    }
    if (this.observationStreak % 12 === 0)
      this.pending.add(
        `[Progress check] ${this.observationStreak} read/execute tool calls since the last successful explicit write. Summarize what is known and identify the next concrete step. Avoid browsing unrelated files or repeatedly loading skills. If a skill helper is unavailable at its documented location, report that limitation and use available tools; do not search the entire host filesystem.`,
      )
  }

  takeHint(mode: PolicyMode, semanticAvailable: boolean): string {
    if (!this.pending.size) return ''
    const hints = [...this.pending]
    this.pending.clear()
    if (semanticAvailable && !this.searched)
      hints.push(
        'Use semantic_search to locate relevant symbols by intent, then read only the needed ranges. Use search_code for exact text, or when semantic search is unavailable or has no relevant hits.',
      )
    // One short closing line: the specific hints above already say what to do next.
    hints.push(
      mode === 'plan'
        ? 'Remain read-only; deliver the analysis or plan once the evidence is sufficient.'
        : 'If blocked, state the concrete missing information; do not invent changes to satisfy this reminder.',
    )
    return hints.join('\n')
  }
}
