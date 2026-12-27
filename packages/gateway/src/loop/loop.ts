import type { ToolCall } from '../contracts/model.ts'
import type { ToolResult } from '../tools/tool.ts'

/** `clarifying`: the turn ends with questions to the user, before any work. */
export type LoopPhase = 'preparing' | 'clarifying' | 'executing' | 'verifying' | 'reviewing'

/** A kind of task that the model can choose from. */
export interface TaskKind {
  name: string
  /** For the model, which picks the kind. */
  description: string
  /**
   * `observe`: the answer has to rest on something looked up. `change`: something has to be done with a tool. Unset: the model may simply
   * answer.
   */
  work?: 'observe' | 'change'
}

/** What the model understood of the request before it started. */
export interface TaskContract {
  goal: string
  /** The name of a kind. */
  taskKind: string
  criteria: { id: string; text: string }[]
  steps: { id: string; text: string }[]
}

/**
 * What a finished tool call showed. `observation`: something was looked up. `change`: something is different now, so that earlier
 * observations and checks are out of date. `check`: a test with a result of its own, such as a test run; `name` tells which runs are the same
 * check. `nothing`: the answer cannot rest on it.
 */
export type EvidenceReport = { kind: 'observation' | 'change' | 'nothing' } | { kind: 'check'; name: string; passed: boolean }

/** A call that the answer may rest on. */
export interface Evidence {
  callId: string
  tool: string
  kind: 'observation' | 'change' | 'check'
  /** The beginning of the arguments and of the result. */
  input: string
  result: string
  /** Of a `check`. */
  name?: string
  passed?: boolean
  /** Something changed since this lookup. It still shows what was true before. */
  outdated?: true
}

export interface LoopFacts {
  /** A tool changed something in this turn, or may have. */
  readonly changed: boolean
  /** Without checks from before the last change. Such lookups are marked as `outdated`. */
  readonly evidence: readonly Evidence[]
}

/** What has to happen before the user gets the answer. */
export interface Requirements {
  /** The model judges the answer against contract and evidence in a request of its own. */
  verify: boolean
  /** The answer rests on something looked up, or on a check. */
  observation: boolean
  /** A check passed since the last change, and none failed. */
  check: boolean
  /** A second judgement after the verification. */
  review: boolean
}

/**
 * Turns the chat loop into one that finishes tasks: the model writes a contract, works, and has its answer verified against what the tools
 * really returned before the user sees it. An answer that does not hold goes back to the model with the reasons. `{}` is enough to start.
 */
export interface Loop<C> {
  /** Further kinds of task, besides `conversation`, `answer`, `analysis` and `action`. */
  kinds?: readonly TaskKind[]
  /** Lines added to the prompts of the phases, such as `- Amounts are in euros.` */
  guidance?: Partial<Record<Exclude<LoopPhase, 'clarifying'>, string>>
  /**
   * What this answer needs, on top of the defaults: a task of the kind `observe` or `change` is verified, and so is any answer once tools were
   * used. A field can only add a duty, never remove one. Must not have effects, because it is asked often. When it throws, the turn ends.
   */
  requirements?(contract: Readonly<TaskContract>, facts: LoopFacts, ctx: C): Partial<Requirements> | undefined
  /**
   * What a call showed. Unset, or undefined: a `read` tool that succeeded is an observation, and a `write` tool that ran is a change, also when
   * it failed. Say `check` for a tool that tests something, and say `observation` for a `write` tool that changed nothing.
   */
  evidence?(call: ToolCall, result: ToolResult, ctx: C): EvidenceReport | undefined
  /**
   * A call for the gateway to make itself when an answer lacks only a check, asked once per change. It goes through `beforeTool`, `authorize`
   * and the limits like a call of the model. Unset: the model is told to run one.
   */
  missingCheck?(facts: LoopFacts, ctx: C): { name: string; arguments: Record<string, unknown> } | undefined
  /**
   * Lets the model ask the user before it begins, when the request can mean different things and no tool can tell which, or when it is broad and a matter of taste. The turn then ends with
   * the questions and the outcome `blocked`, and the answer of the user begins a new one. `false` for a turn that nobody can answer.
   * Default: true.
   */
  clarify?: boolean
  /**
   * Whether the gateway may run this failed check again after a change, so that the model gets the new result without asking for it. Say `true`
   * only when nobody has to approve the call. It is not asked for a check that took longer than 30 seconds. When it throws, the turn ends.
   * Unset: only the model runs it again.
   */
  recheck?(call: ToolCall, ctx: C, signal: AbortSignal): boolean | Promise<boolean>
  /**
   * Names the current state of what the tools work on, such as a version or a hash. It is asked around every call and before the answer. When
   * it differs, someone else has changed something, and what was looked up before does not suffice any more. Unset: only the calls of this turn
   * count as changes. When it throws, the turn ends. A source that never comes to rest, such as a directory with a log that grows, holds the turn
   * up twice. After that the latest lookups and checks count as they are.
   */
  sourceVersion?(ctx: C, signal: AbortSignal): string | Promise<string>
  /** Answers held back in a row, without a new tool call between them, before the turn ends with `no_progress`. Default: 3. */
  maxRejections?: number
}

/** The part of a `RunState` that belongs to the loop. */
export interface LoopState {
  contract: TaskContract
  /** The model wrote no usable contract, so its kind is a guess. */
  fallback?: true
  /** What the user has written since, and the contract does not know yet. */
  added?: string[]
  changed: boolean
  evidence: Evidence[]
  /** By a hash of the call: a hash of its last result, and how often in a row it came. */
  repeats: Record<string, { result: string; count: number }>
  sinceChange: number
  hints: string[]
  rejections: number
  /** Why the last answer was held back. `after`: the tool call that had run last. */
  feedback?: { draft: string; issues: string[]; after?: string }
  /** The gateway runs a check of its own, for this answer. */
  check?: { callId: string; draft: string; round: number }
  /** The check that ran last. `outdated`: something has changed since. */
  lastCheck?: { tool: string; arguments: Record<string, unknown>; passed: boolean; durationMs?: number; outdated?: true }
  /** Such a check was proposed since the last change. */
  checkProposed?: true
  source?: string
  /** How often a change from outside has cost an answer or a check. */
  disturbed?: number
  /** The model has heard that the limits of the turn come near. */
  warned?: true
}
