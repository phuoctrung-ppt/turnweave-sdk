import { createHash } from 'node:crypto'

// ── Loop state machine contract ──────────────────────────────

export type LoopStateName =
  | 'prompt_received'
  | 'understanding'
  | 'planning'
  | 'executing'
  | 'observing'
  | 'recovering'
  | 'verifying'
  | 'reviewing'
  | 'completing'
  | 'done'
  | 'stopped'

export type LoopStopReason =
  | 'completed'
  | 'aborted'
  | 'max_iterations'
  | 'max_tool_calls'
  | 'repeated_tool_call'
  | 'max_consecutive_errors'
  | 'timeout'
  | 'budget_exceeded'
  /** Candidate answers kept being rejected without any tool progress in between. */
  | 'no_progress'
  /** Non-retryable provider or runtime failure; the error is rethrown to the caller. */
  | 'failed'

export interface LoopState {
  name: LoopStateName
  iteration: number
  toolCallCount: number
  startedAt: number
  stopReason?: LoopStopReason
  /** Hash of the most recent tool call signature; only the trailing run of repeats matters. */
  lastToolSignature?: string
  /** Length of the trailing run of identical tool calls ending with `lastToolSignature`. */
  repeatedToolCalls: number
  consecutiveErrors: number
}

/** Fixed-size identity of a canonical tool signature (see toolSignature). */
export function hashToolSignature(signature: string): string {
  return createHash('sha256').update(signature).digest('base64url').slice(0, 22)
}

/** Count a tool call toward the repetition guard in O(1) state. */
export function recordToolSignature(state: LoopState, signature: string): void {
  state.repeatedToolCalls = state.lastToolSignature === signature ? state.repeatedToolCalls + 1 : 1
  state.lastToolSignature = signature
}

export function resetToolRepetition(state: LoopState): void {
  state.lastToolSignature = undefined
  state.repeatedToolCalls = 0
}

/** Accept checkpoints written before repetition was tracked as a counter. */
export function normalizeLoopState(state: LoopState & { lastToolSignatures?: string[] }): LoopState {
  const { lastToolSignatures: legacy, ...rest } = state
  if (rest.repeatedToolCalls !== undefined || !legacy) return { ...rest, repeatedToolCalls: rest.repeatedToolCalls ?? 0 }
  let repeated = 0
  for (let i = legacy.length - 1; i >= 0 && legacy[i] === legacy.at(-1); i--) repeated++
  const last = legacy.at(-1)
  return { ...rest, lastToolSignature: last === undefined ? undefined : hashToolSignature(last), repeatedToolCalls: repeated }
}

export function createInitialLoopState(
  now: number = Date.now(),
): LoopState {
  return {
    name: 'prompt_received',
    iteration: 0,
    toolCallCount: 0,
    startedAt: now,
    repeatedToolCalls: 0,
    consecutiveErrors: 0,
  }
}

// ── Structural transition graph ─────────────────────────────
//
// This graph defines structurally valid transitions.
//
// Completion authorization remains the responsibility of
// LoopController. A valid transition does not imply that
// verification or review obligations have been satisfied.

const ALLOWED_TRANSITIONS: Record<
  LoopStateName,
  readonly LoopStateName[]
> = {
  prompt_received: [
    'understanding',
    'stopped',
  ],

  understanding: [
    'planning',
    'executing',
    'stopped',
  ],

  planning: [
    'executing',
    'stopped',
  ],

  executing: [
    'observing',
    'recovering',
    'stopped',
  ],

  observing: [
    'planning',
    'executing',
    'verifying',
    'completing',
    'recovering',
    'stopped',
  ],

  recovering: [
    'planning',
    'executing',
    'stopped',
  ],

  verifying: [
    'reviewing',
    'completing',
    'executing',
    'recovering',
    'stopped',
  ],

  reviewing: [
    'completing',
    'executing',
    'recovering',
    'stopped',
  ],

  completing: [
    'executing',
    'done',
    'stopped',
  ],

  done: [],

  stopped: [],
}

export function canTransition(
  from: LoopStateName,
  to: LoopStateName,
): boolean {
  return ALLOWED_TRANSITIONS[from]?.includes(to) ?? false
}

/**
 * All runtime transitions pass through the same
 * enforceable structural graph.
 */
export function transitionLoopState(
  state: LoopState,
  next: LoopStateName,
): void {
  if (!canTransition(state.name, next)) {
    throw new Error(
      `Invalid loop transition: ${state.name} -> ${next}`,
    )
  }

  state.name = next
}
