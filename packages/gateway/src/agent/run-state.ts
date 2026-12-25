import type { ModelMessage, ModelUsage, ToolCall } from '../contracts/model.js'
import { AGENT_MESSAGES as MSG } from '../messages/agent.js'
import type { ToolOutput, ToolResult } from '../tools/tool.js'
import { openCalls } from './history.js'
import { toResult } from './tool-result.js'

/** Why the turn waits: `approval`, because `authorize` answered `ask`, or `client-tool`, because the tool has no `execute`. */
export type PendingReason = 'approval' | 'client-tool'

/** What a person or a client has to answer. The arguments are those that will run, after `beforeTool`. */
export type Pending = ToolCall & { reason: PendingReason }

export type Decision = { callId: string } & (
  | { type: 'approve' }
  /** `reason`: for the model to read. */
  | { type: 'reject'; reason?: string }
  /** What the client made of a `client-tool` call. */
  | { type: 'result'; output: ToolOutput })

/** A call without a result. Without a `reason` it waits only for its turn, behind one that needs an answer. */
export interface OpenCall extends ToolCall {
  reason?: PendingReason
  approved?: true
  /** What `beforeTool` or the client answered in place of the tool. */
  answer?: ToolResult
}

/**
 * All that is needed to go on with a turn, in any process: plain JSON, as long as the `data` of tools is. Keep it on the server. Whoever can
 * change it decides what runs, and it holds the results of tools.
 */
export interface RunState {
  schemaVersion: 1
  /** The same for the whole turn, however often it is suspended. */
  runId: string
  /** The conversation up to the open calls. Not for `stream`, because their results are missing. */
  messages: ModelMessage[]
  calls: OpenCall[]
  used: { rounds: number; toolCalls: number }
  usage: ModelUsage
}

/** An open call with its answer applied. */
export type ResumedCall = { call: OpenCall; rejected?: ToolResult }

/** Checks everything before anything runs. Calls without a decision stay open. */
export function applyDecisions(state: RunState, decisions: readonly Decision[]): ResumedCall[] {
  assertState(state)
  const answers = new Map<string, Decision>()
  for (const decision of decisions) {
    const { callId } = decision
    const reason = state.calls.find(({ id }) => id === callId)?.reason
    if (!reason) throw new TypeError(MSG.unknownDecision(callId))
    if (answers.has(callId)) throw new TypeError(MSG.repeatedDecision(callId))
    if (decision.type !== 'reject' && decision.type !== (reason === 'approval' ? 'approve' : 'result')) throw new TypeError(MSG.wrongDecision(callId, reason))
    answers.set(callId, decision)
  }
  return structuredClone(state.calls).map(call => {
    const decision = answers.get(call.id)
    if (!decision) return { call }
    if (decision.type === 'reject') return { call, rejected: { content: MSG.rejected(call.name, decision.reason), isError: true } }
    const { reason: _, ...rest } = call
    // Whoever has run the tool needs no approval any more. A `deny` still counts.
    return { call: { ...rest, approved: true, ...(decision.type === 'result' && { answer: toResult(call.name, structuredClone(decision.output)) }) } }
  })
}

/** The conversation for a user who asks something else instead of deciding. The model learns that the open calls did not run. */
export function withoutAnswers(messages: readonly ModelMessage[], calls: readonly OpenCall[]): ModelMessage[] {
  return [...messages, ...calls.map(({ id, name }): ModelMessage => (
    { role: 'tool', toolCallId: id, toolName: name, content: MSG.givenUp(name), toolSuccess: false }))]
}

function assertState(state: RunState): void {
  if (state?.schemaVersion !== 1) throw new TypeError(MSG.unknownState(state?.schemaVersion))
  const { messages, calls, used } = state
  const counts = [used?.rounds, used?.toolCalls].every(count => Number.isSafeInteger(count) && count > 0)
  if (!counts || !Array.isArray(messages) || !Array.isArray(calls) || !calls.length) throw new TypeError(MSG.brokenState)
  const open = openCalls(messages)
  if (open.size !== calls.length || calls.some(({ id }) => !open.delete(id))) throw new TypeError(MSG.brokenState)
}
