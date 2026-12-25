import { randomUUID } from 'crypto'
import { createInitialLoopState, normalizeLoopState, resetToolRepetition, type LoopState } from './loop-state.js'
import { resolveLimits, type LoopLimits } from './loop-guard.js'
import { LoopController, type CandidateStamp, type ReviewMode } from './loop-controller.js'
import { TurnProgress } from './progress.js'
import type { LoopStage, TaskKind } from './loop-protocol.js'
import type { AgentLoopSnapshot } from './loop-snapshot.js'
import type { WorkspaceSnapshot } from '../workspace/evidence-tracker.js'
import type { PolicyMode } from '../policy/engine.js'
import type { TaskHandoffBudget } from './types.js'
import type { ToolCall } from '../contracts/model.js'

/** The loop state that represents each lifecycle stage; stage and state always change together. */
export const STAGE_STATE: Record<LoopStage, LoopState['name']> = {
  preparation: 'understanding', execution: 'executing', verify: 'verifying', review: 'reviewing',
}

/**
 * `pendingPrompt` values: undefined asks for the current stage's phase prompt;
 * CONTINUE_FROM_TOOL_RESULTS continues from paired tool results without a new
 * user message; any other string is the phase prompt already in history.
 */
export const CONTINUE_FROM_TOOL_RESULTS = ''

export interface Candidate {
  content: string
  /** Index of the internal draft in the message history. */
  index: number
  revision: number
  stamp: CandidateStamp
}

/** Tool call ids that start with this belong to checks the runtime re-runs itself. */
export const RECHECK_ID = 'recheck-'
/** Output the runtime keeps from one stream (stdout, stderr) of a re-run check. */
export const RECHECK_OUTPUT_BYTES = 6 * 1024

/** The outcome of the latest check that ran in the workspace root. */
export interface LastCheck { command: string; passed: boolean; durationMs: number; revision: number }

/** Everything one user task owns across its runs (retries and report continuations). */
export interface ActiveTurn {
  id: string
  state: LoopState
  stage: LoopStage
  limits: Required<LoopLimits>
  progress: TurnProgress
  controller: LoopController
  requestId: string
  goal: string
  requiredTaskKind?: TaskKind
  deadlineAt?: number
  feedback: string[]
  pendingPrompt?: string
  controlRetries: number
  /** Candidates rejected since tools last ran; bounds answer/reject cycles that make no progress. */
  rejections: number
  /** `revision:signature` of calls dispatched this turn; a repeat brings no new evidence. */
  seenCalls?: Set<string>
  /** The contract was substituted after preparation failed, so its task kind is a guess. */
  fallbackContract?: boolean
  candidate?: Candidate
  workspace?: WorkspaceSnapshot
  /** Workspace-relative files this turn read; undefined after a restore, where every change counts. */
  readPaths?: Set<string>
  /** Workspace files changed outside the agent that invalidated the last candidate; named in feedback. */
  externalChanges?: string[]
  /** The model's accepted preparation reply; while it states the contract, phase data need not repeat it. */
  preparationReply?: string
  /** The last candidate the runtime held back; shown, marked unverified, if the turn stops without one. */
  lastDraft?: string
  /** Project checks the runtime runs itself for a candidate held back only for missing check evidence. */
  autoCheck?: { call: ToolCall; draft: string; sent: boolean }
  /** Workspace revision of the last runtime-run check; it runs once per revision. */
  autoCheckedRevision?: number
  /** History units right after the last in-task compaction; the next one waits for 4 more. */
  compactedAtUnits?: number
  /** Last attempt over the threshold that could not shrink the request; not repeated until something changes. */
  compactionStuck?: { units: number; revision: number }
  /** Latest check that ran in the workspace root; not saved in snapshots, so a resumed task runs its own first check. */
  lastCheck?: LastCheck
  /** A re-run of the failed check, queued after edits and sent before the next model request; dropped when Execute ends. */
  recheck?: ToolCall
  /** Bumped when a run starts and ends; work started under another generation is abandoned. */
  generation: number
}

type JsonLimits = AgentLoopSnapshot['limits']

export function limitsToJson(limits: Required<LoopLimits>): JsonLimits {
  return Object.fromEntries(Object.entries(limits).map(([key, value]) => [key, value === Infinity ? 'unlimited' : value])) as JsonLimits
}

export function limitsFromJson(limits: JsonLimits): Required<LoopLimits> {
  return resolveLimits(Object.fromEntries(Object.entries(limits).map(([key, value]) => [key, value === 'unlimited' ? Infinity : value])))
}

export function createTurn(input: { goal: string; requiredTaskKind?: TaskKind; limits?: LoopLimits; deadlineAt?: number; handoff?: TaskHandoffBudget; review?: ReviewMode }): ActiveTurn {
  const { handoff } = input
  const own = resolveLimits(input.limits)
  let limits = own
  if (handoff) {
    // A delegated task never gets more than either its parent's remainder or its own configuration.
    const inherited = limitsFromJson(handoff.limits)
    limits = resolveLimits(Object.fromEntries((Object.keys(own) as Array<keyof typeof own>).map(key => [key, Math.min(inherited[key], own[key])])))
  }
  const state = createInitialLoopState(handoff?.state.startedAt)
  if (handoff) {
    state.iteration = handoff.state.iteration
    state.toolCallCount = handoff.state.toolCallCount
    const inherited = normalizeLoopState(handoff.state)
    state.lastToolSignature = inherited.lastToolSignature
    state.repeatedToolCalls = inherited.repeatedToolCalls
    state.consecutiveErrors = handoff.state.consecutiveErrors
  }
  return {
    id: randomUUID(), state, stage: 'preparation', limits, progress: new TurnProgress(), controller: new LoopController(input.review),
    requestId: '', goal: input.goal, requiredTaskKind: input.requiredTaskKind, deadlineAt: handoff?.deadlineAt ?? input.deadlineAt,
    feedback: [], controlRetries: 0, rejections: 0, generation: 0, readPaths: new Set(),
  }
}

/** Absolute deadline: the runtime limit, capped by an inherited or configured deadline. */
export function turnDeadline(turn: ActiveTurn, fallback?: number): number {
  return Math.min(turn.state.startedAt + turn.limits.maxRuntimeMs, turn.deadlineAt ?? fallback ?? Infinity)
}

export function snapshotTurn(turn: ActiveTurn, extra: { policyMode: PolicyMode; retryable: boolean; interrupted: boolean }): AgentLoopSnapshot {
  return structuredClone({
    version: 1, policyMode: extra.policyMode, id: turn.id, state: turn.state, stage: turn.stage, limits: limitsToJson(turn.limits),
    progress: turn.progress.snapshot(), controller: turn.controller.snapshot(), requestId: turn.requestId,
    goal: turn.goal, requiredTaskKind: turn.requiredTaskKind, deadlineAt: turn.deadlineAt, feedback: turn.feedback,
    pendingPrompt: turn.pendingPrompt, controlRetries: turn.controlRetries, rejections: turn.rejections, candidate: turn.candidate, compactedAtUnits: turn.compactedAtUnits,
    workspace: turn.workspace && { ...turn.workspace, files: [...turn.workspace.files] },
    retryable: extra.retryable, interrupted: extra.interrupted,
  })
}

/** Restoring never grants completion: verdicts are re-earned and stale candidates are dropped. */
export function restoreTurn(saved: AgentLoopSnapshot, review?: ReviewMode): ActiveTurn {
  if (saved.version !== 1) throw new Error('Unsupported loop checkpoint version')
  const progress = new TurnProgress(); progress.restore(saved.progress)
  const controller = new LoopController(review); controller.restore(saved.controller)
  const copy = structuredClone(saved)
  const turn: ActiveTurn = {
    id: copy.id, state: normalizeLoopState(copy.state), stage: copy.stage, limits: limitsFromJson(copy.limits), progress, controller,
    requestId: copy.requestId, goal: copy.goal, requiredTaskKind: copy.requiredTaskKind, deadlineAt: copy.deadlineAt,
    feedback: copy.feedback, pendingPrompt: copy.pendingPrompt, controlRetries: copy.controlRetries ?? 0,
    rejections: copy.rejections ?? 0, generation: 0, compactedAtUnits: copy.compactedAtUnits,
    workspace: copy.workspace && { ...copy.workspace, files: new Map(copy.workspace.files) },
  }
  // A finished turn is history: its state and stop reason must survive restoration unchanged.
  if (isFinished(turn)) return turn
  const judging = turn.stage === 'verify' || turn.stage === 'review'
  if (copy.candidate && copy.candidate.revision === controller.getRevision()) {
    turn.candidate = { content: copy.candidate.content, index: copy.candidate.index, revision: copy.candidate.revision,
      stamp: controller.registerCandidate(randomUUID(), copy.candidate.revision, copy.workspace?.root ?? '.') }
    // Restored evidence must be verified again before review can grant completion.
    if (turn.stage === 'review') moveTo(turn, 'verify')
  } else if (judging) {
    // A stale candidate cannot be judged; produce a fresh one from current evidence.
    moveTo(turn, 'execution')
  }
  return turn
}

export function isFinished(turn: ActiveTurn): boolean {
  return turn.state.name === 'done' || turn.state.name === 'stopped'
}

/**
 * Reopen a turn stopped for repetition once new evidence arrived. Without a
 * contract the turn returns to preparation; otherwise it resumes execution.
 */
export function resumeStoppedTurn(turn: ActiveTurn): void {
  if (turn.state.name !== 'stopped' || turn.state.stopReason !== 'repeated_tool_call') throw new Error('Only a repetition stop can be resumed')
  turn.state.stopReason = undefined
  resetToolRepetition(turn.state)
  turn.state.consecutiveErrors = 0
  turn.progress.clearRecovery()
  turn.controller.invalidateVerdicts()
  turn.candidate = undefined
  turn.recheck = undefined
  turn.controlRetries = 0
  turn.rejections = 0
  moveTo(turn, turn.controller.getContract() ? 'execution' : 'preparation')
}

/** Lifecycle-only relocation outside a run (restore/resume); runs move through LoopMachine. */
function moveTo(turn: ActiveTurn, stage: LoopStage): void {
  turn.stage = stage
  turn.state.name = STAGE_STATE[stage]
  turn.pendingPrompt = undefined
}
