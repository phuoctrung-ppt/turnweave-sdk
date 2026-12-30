import type { ModelMessage } from '../contracts/model.ts'
import { LOOP_MESSAGES as MSG } from '../messages/loop.ts'
import type { Loop, LoopState, Requirements } from './loop.ts'
import { criteriaOf } from './verification.ts'

/** What the loop says to the model stands only in the request. The conversation that the host saves stays free of it. */
export function toWork<C>(state: LoopState, loop: Loop<C>, verify: boolean, messages: readonly ModelMessage[]): ModelMessage[] {
  const { contract, feedback, hints } = state
  if (!verify) return [...messages]
  const contractText = MSG.execute({ ...contract, criteria: criteriaOf(state) }, loop.guidance?.executing)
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

export function toVerify<C>(
  state: LoopState,
  loop: Loop<C>,
  messages: readonly ModelMessage[],
  draft: string,
  needs: Requirements,
  unmet: readonly string[],
): ModelMessage[] {
  const { length } = state.evidence
  const evidence = state.evidence.map(({ callId, ...item }, index) => {
    const shorter = index < length - RECENT && { input: item.input.slice(0, SHORT), result: item.result.slice(0, SHORT) }
    return { id: `E${index + 1}`, call: callId, ...item, ...shorter }
  })
  const contract = { ...state.contract, criteria: criteriaOf(state) }
  return say(answered(messages, draft), MSG.verify({ contract, needs, evidence, unmet }, loop.guidance?.verifying))
}

export function toReview<C>(state: LoopState, loop: Loop<C>, messages: readonly ModelMessage[], draft: string): ModelMessage[] {
  return say(answered(messages, draft), MSG.review({ ...state.contract, criteria: criteriaOf(state) }, loop.guidance?.reviewing))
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

/** Of the evidence that is older than the last `RECENT` calls, the verification gets less. The full results stand in the conversation. */
const RECENT = 40
const SHORT = 80
