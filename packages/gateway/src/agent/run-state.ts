import type { ModelMessage, ModelUsage, ToolCall } from '../contracts/model.ts'
import { AGENT_MESSAGES as MSG } from '../messages/agent.ts'
import type { LoopState } from '../loop/loop.ts'
import type { ToolOutput, ToolResult } from '../tools/tool.ts'
import { openCalls } from './history.ts'
import { toResult } from './tool-result.ts'

/**
 * Why the turn waits: `approval`, because `authorize` answered `ask`, `client-tool`, because the tool has no `execute`, or `unknown-outcome`,
 * because the process stopped while the tool ran, so that it may have taken effect or not.
 */
export type PendingReason = 'approval' | 'client-tool' | 'unknown-outcome'

/**
 * What a person or a client has to answer. The arguments are those that will run, after `beforeTool`. `operationKey` is the one that the tool
 * gets: look up with it what became of an `unknown-outcome`.
 */
export type Pending = ToolCall & { reason: PendingReason; operationKey: string }

export type Decision = { callId: string } &
  /** An `unknown-outcome` runs again, with the same `operationKey`. Do so only if your backend refuses repetitions. */
  (
    | { type: 'approve' }
    /** `reason`: for the model to read. */
    | { type: 'reject'; reason?: string }
    /** What the client made of a `client-tool` call, or what you have found out about an `unknown-outcome`. */
    | { type: 'result'; output: ToolOutput }
  )

/** A call without a result. Without a `reason` it waits only for its turn, behind another one. */
export interface OpenCall extends ToolCall {
  reason?: PendingReason
  approved?: true
  /** What `beforeTool` or the client answered in place of the tool. */
  answer?: ToolResult
  /** Neither `beforeTool` nor `authorize` has seen it. */
  untouched?: true
  /** What the model gets in any case, because the call was wrong or rejected. */
  refused?: ToolResult
  /** It has been run before, and nobody saw the end. */
  started?: true
}

/**
 * All that is needed to go on with a turn, in any process: plain JSON, as long as the `data` of tools is. Keep it on the server. Whoever can
 * change it decides what runs, and it holds the results of tools.
 */
export interface RunState {
  /** 2 with a `loop`, which older versions cannot go on with. */
  schemaVersion: 1 | 2
  /** The same for the whole turn, however often it is suspended. */
  runId: string
  /** The conversation up to the open calls. Not for `stream`, because their results are missing. */
  messages: ModelMessage[]
  calls: OpenCall[]
  used: { rounds: number; toolCalls: number }
  usage: ModelUsage
  /** Only of a gateway with the option `loop`. */
  loop?: LoopState
}

const FITTING: Record<PendingReason, readonly Decision['type'][]> = {
  approval: ['approve', 'reject'],
  'client-tool': ['result', 'reject'],
  'unknown-outcome': ['result', 'approve', 'reject'],
}

/** Hashed, because the ID of a call comes from the provider and may be of any length and script. */
export async function operationKey(runId: string, callId: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([runId, callId])))
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
}

/** Checks everything before anything runs. Calls without a decision stay open. */
export function applyDecisions(state: RunState, decisions: readonly Decision[]): OpenCall[] {
  assertState(state)
  const answers = new Map<string, Decision>()
  for (const decision of decisions) {
    const { callId } = decision
    const reason = state.calls.find(({ id }) => id === callId)?.reason
    if (!reason) throw new TypeError(MSG.unknownDecision(callId))
    if (answers.has(callId)) throw new TypeError(MSG.repeatedDecision(callId))
    if (!FITTING[reason]?.includes(decision.type)) throw new TypeError(MSG.wrongDecision(callId, reason))
    answers.set(callId, decision)
  }
  return structuredClone(state.calls).map((call): OpenCall => {
    const decision = answers.get(call.id)
    if (!decision) return call
    const { reason: _, ...rest } = call
    if (decision.type === 'reject') {
      const { name, started } = call
      return {
        ...rest,
        refused: { content: started ? MSG.unknownOutcome(name, decision.reason) : MSG.rejected(name, decision.reason), isError: true },
      }
    }
    // Whoever has run the tool needs no approval any more. A `deny` still counts.
    return { ...rest, approved: true, ...(decision.type === 'result' && { answer: toResult(call.name, structuredClone(decision.output)) }) }
  })
}

/**
 * The conversation of a turn that nobody goes on with, for a user who asks something else after it broke off. It keeps what the tools have done,
 * and the model learns what is known of the other calls. Add the new question and pass it as `messages`. The `state` is over then.
 */
export function conversationOf(state: RunState): ModelMessage[] {
  assertState(state)
  return brokenOff(state.messages, state.calls)
}

/** A copy that a new question can follow, whatever the turn was doing. */
export function brokenOff(sofar: readonly ModelMessage[], calls: readonly OpenCall[]): ModelMessage[] {
  const messages = structuredClone(withoutAnswers(sofar, calls))
  // The next question follows. Some servers insist that user and assistant take turns.
  if (messages.at(-1)?.role === 'user') messages.push({ role: 'assistant', content: MSG.brokenOff, internal: true })
  return messages
}

export function withoutAnswers(messages: readonly ModelMessage[], calls: readonly OpenCall[]): ModelMessage[] {
  return [
    ...messages,
    ...calls.map(({ id, name, started, refused }): ModelMessage => ({
      role: 'tool',
      toolCallId: id,
      toolName: name,
      content: refused?.content ?? (started ? MSG.unknownOutcome(name) : MSG.givenUp(name)),
      toolSuccess: false,
    })),
  ]
}

function assertState(state: RunState): void {
  if (state?.schemaVersion !== 1 && state?.schemaVersion !== 2) throw new TypeError(MSG.unknownState(state?.schemaVersion))
  const { messages, calls, used } = state
  if ((state.schemaVersion === 2) !== (typeof state.loop === 'object' && state.loop !== null)) throw new TypeError(MSG.brokenState)
  const counts = [used?.rounds, used?.toolCalls].every(count => Number.isSafeInteger(count) && count >= 0) && used.rounds > 0
  if (!counts || !Array.isArray(messages) || !Array.isArray(calls)) throw new TypeError(MSG.brokenState)
  // Without calls it is the state after the last tool or a message of the user, and the model goes on.
  if (!calls.length && !['tool', 'user'].includes(messages.at(-1)?.role ?? '')) throw new TypeError(MSG.brokenState)
  const open = openCalls(messages)
  if (open.size !== calls.length || calls.some(({ id }) => !open.delete(id))) throw new TypeError(MSG.brokenState)
}
