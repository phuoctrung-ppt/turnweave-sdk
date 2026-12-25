import type { ModelMessage, ModelToolSpec } from '../contracts/model.js'
import { AGENT_MESSAGES } from '../messages/agent.js'
import { estimateMessagesTokens } from '../prompts/composer.js'
import { goalIndex } from './message-history.js'
import { imagesOf } from '../images/messages.js'
import { estimateRequestTokens, imagesAsText } from './request-context.js'
import { TASK_SUMMARY_CHARS } from './task-summary.js'

/** Compact when the untrimmed request passes this share of the budget... */
export const COMPACT_AT = 0.8
/** ...down to at most this share... */
export const COMPACT_TARGET = 0.4
/** ...never touching the newest exchanges within this share. */
export const RECENT_SHARE = 0.25

const PHASE_PROMPT = /^\[Loop phase: (\w+)\]/
const MASK_MIN_CHARS = 200

export interface CompactionInput {
  /** Full history, system message at index 0. */
  history: readonly ModelMessage[]
  budgetTokens: number
  tools: ModelToolSpec[]
  /** Tool results that must stay verbatim (current-revision evidence). */
  pinnedCallIds: ReadonlySet<string>
  /** Messages the summary must not replace, because a later prompt refers to them. */
  keep?: (message: ModelMessage) => boolean
  summarize: (removed: readonly ModelMessage[]) => string
}

export interface CompactionOutcome { body: ModelMessage[]; masked: number; removed: number; beforeTokens: number; afterTokens: number }

/** Body indices grouped into units: an assistant message with the tool results after it, or one other message. */
function units(history: readonly ModelMessage[]): number[][] {
  const grouped: number[][] = []
  for (let i = 1; i < history.length; i++) {
    if (history[i].role === 'tool' && grouped.length && history[grouped.at(-1)![0]].role === 'assistant') grouped.at(-1)!.push(i)
    else grouped.push([i])
  }
  return grouped
}

export function countUnits(history: readonly ModelMessage[]): number {
  return units(history).length
}

/** Whether the untrimmed request passes the compaction threshold. */
export function needsCompaction(history: readonly ModelMessage[], tools: ModelToolSpec[], budgetTokens: number): boolean {
  return estimateRequestTokens(history, tools) > COMPACT_AT * budgetTokens
}

/**
 * One-shot compaction of a running task: mask old tool outputs, then, if that is not
 * enough, replace the oldest exchanges with a summary. Requests after it only append,
 * so the provider's prefix cache survives until the next compaction.
 */
export function compactInTask(input: CompactionInput): CompactionOutcome | undefined {
  const { history, budgetTokens, tools, pinnedCallIds } = input
  const size = (body: readonly ModelMessage[]) => estimateRequestTokens([history[0], ...body], tools)
  const beforeTokens = estimateRequestTokens(history, tools)
  if (beforeTokens <= COMPACT_AT * budgetTokens) return undefined

  const grouped = units(history)
  let latestPhase = -1
  for (let i = history.length - 1; i > 0 && latestPhase < 0; i--) {
    const message = history[i]
    if (message.role === 'user' && message.internal && PHASE_PROMPT.test(message.content)) latestPhase = i
  }
  const goal = goalIndex(history)
  const isProtected = grouped.map(unit => unit.some(i => i === goal || i === latestPhase || input.keep?.(history[i])
    || (history[i].role === 'tool' && pinnedCallIds.has((history[i] as Extract<ModelMessage, { role: 'tool' }>).toolCallId))))
  // The newest exchanges stay as they are; at least the last one.
  const recent = new Set<number>()
  let recentTokens = 0
  for (let u = grouped.length - 1; u >= 0; u--) {
    const tokens = estimateMessagesTokens(grouped[u].map(i => history[i]))
    if (recent.size && recentTokens + tokens > RECENT_SHARE * budgetTokens) break
    recent.add(u)
    recentTokens += tokens
  }

  // Masking: outputs outside the recent window become one-line stubs.
  const calls = new Map(history.flatMap(message => message.role === 'assistant' ? message.toolCalls ?? [] : []).map(call => [call.id, call]))
  const current = history.slice()
  let masked = 0
  grouped.forEach((unit, u) => {
    if (recent.has(u)) return
    for (const i of unit) {
      const message = history[i]
      if (message.role === 'user' && message.internal && imagesOf(message).length) {
        current[i] = imagesAsText(message)
        masked++
        continue
      }
      if (message.role !== 'tool' || pinnedCallIds.has(message.toolCallId) || message.content.length <= MASK_MIN_CHARS) continue
      const args = calls.get(message.toolCallId)?.arguments ?? {}
      const target = [args.path, args.command, args.pattern, args.query, args.name].find(value => typeof value === 'string') as string | undefined
      current[i] = { ...message, content: AGENT_MESSAGES.outputMasked(message.toolName, (target ?? '').slice(0, 160), message.toolSuccess !== false) }
      masked++
    }
  })
  const body = (drop: ReadonlySet<number>, summary?: ModelMessage) => {
    const out: ModelMessage[] = []
    let placed = false
    grouped.forEach((unit, u) => {
      if (drop.has(u)) {
        // One summary, where the first removed exchange stood.
        if (summary && !placed) out.push(summary)
        placed = true
        return
      }
      for (const i of unit) out.push(current[i])
    })
    return out
  }
  const target = COMPACT_TARGET * budgetTokens
  const maskedBody = body(new Set())
  const maskedTokens = size(maskedBody)
  if (maskedTokens <= target) return masked ? { body: maskedBody, masked, removed: 0, beforeTokens, afterTokens: maskedTokens } : undefined

  // Summary: drop the oldest unprotected exchanges until the result fits.
  const placeholder: ModelMessage = { role: 'user', content: 's'.repeat(TASK_SUMMARY_CHARS), internal: true, retrievalQuery: '' }
  const drop = new Set<number>()
  for (let u = 0; u < grouped.length; u++) {
    if (isProtected[u] || recent.has(u)) continue
    drop.add(u)
    // Only a drop changes the size, so only then is it estimated again.
    if (size(body(drop, placeholder)) <= target) break
  }
  if (!drop.size) return masked ? { body: maskedBody, masked, removed: 0, beforeTokens, afterTokens: maskedTokens } : undefined
  // Dropped exchanges are summarized from their original, unmasked messages.
  const removedMessages = [...drop].sort((a, b) => a - b).flatMap(u => grouped[u].map(i => history[i]))
  const summary: ModelMessage = { role: 'user', content: input.summarize(removedMessages), internal: true, retrievalQuery: '' }
  const finalBody = body(drop, summary)
  const afterTokens = size(finalBody)
  // A summary larger than what it replaces is no compaction; keep the masking alone, if any.
  if (afterTokens >= maskedTokens) return masked ? { body: maskedBody, masked, removed: 0, beforeTokens, afterTokens: maskedTokens } : undefined
  return { body: finalBody, masked, removed: removedMessages.length, beforeTokens, afterTokens }
}
