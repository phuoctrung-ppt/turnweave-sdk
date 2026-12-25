import { ProviderError, type ModelMessage } from '../contracts/model.js'
import { estimateMessagesTokens, estimateTokens } from '../prompts/composer.js'
import { latestUserObjective, renderWorkingSummary, summarizeMessages } from './summary.js'

export const COMPACTION_VERSION = 'compaction-v2'

interface Unit {
  start: number
  end: number
  pendingCallIds: string[]
}

export interface CompactionResult {
  version: string
  compacted: boolean
  messages: ModelMessage[]
}

export interface CompactionOptions {
  maxHistoryTokens?: number
  maxSummaryTokens?: number
}

export function compactMessages(
  messages: ModelMessage[],
  keepTokens: number,
  options: CompactionOptions = {},
): CompactionResult {
  const maxHistoryTokens = options.maxHistoryTokens
  const maxSummaryTokens = options.maxSummaryTokens
  if (maxHistoryTokens !== undefined && (!Number.isSafeInteger(maxHistoryTokens) || maxHistoryTokens < 0)) {
    throw new RangeError('maxHistoryTokens must be a non-negative integer')
  }
  if (maxSummaryTokens !== undefined && (!Number.isSafeInteger(maxSummaryTokens) || maxSummaryTokens < 0)) {
    throw new RangeError('maxSummaryTokens must be a non-negative integer')
  }
  const bodyStart = messages[0]?.role === 'system' ? 1 : 0
  const units = buildUnits(messages).filter(unit => unit.start >= bodyStart)
  if (units.length === 0) return enforceHistoryLimit(unchanged(messages), maxHistoryTokens)

  let cut = units.length - 1
  let used = 0
  for (let i = units.length - 1; i >= 0; i--) {
    used += unitTokens(messages, units[i])
    if (used > keepTokens) break
    cut = i
  }

  const firstPending = units.findIndex(unit => unit.pendingCallIds.length > 0)
  if (firstPending !== -1 && firstPending < cut) cut = firstPending

  if (cut === 0) return enforceHistoryLimit(unchanged(messages), maxHistoryTokens)

  const compactedUnits = messages.slice(units[0].start, units[cut].start)
  const kept = messages.slice(units[cut].start)
  const summary: ModelMessage = { role: 'user', content: buildSummary(messages, compactedUnits) }

  return enforceHistoryLimit({
    version: COMPACTION_VERSION,
    compacted: true,
    messages: [...messages.slice(0, bodyStart), summary, ...kept],
  }, maxHistoryTokens, maxSummaryTokens)
}

function enforceHistoryLimit(
  result: CompactionResult,
  maxHistoryTokens: number | undefined,
  maxSummaryTokens?: number,
): CompactionResult {
  const body = result.messages[0]?.role === 'system' ? result.messages.slice(1) : result.messages
  const summary = body.find(message => message.role === 'user' && message.content.includes('WorkingSummary v2:'))
  if (maxSummaryTokens !== undefined && summary && estimateTokens(JSON.stringify(summary)) > maxSummaryTokens) {
    throw new ProviderError('context_exceeded', `Compaction summary exceeds its ${maxSummaryTokens}-token allocation.`, false)
  }
  if (maxHistoryTokens === undefined || estimateMessagesTokens(body) <= maxHistoryTokens) return result
  throw new ProviderError('context_exceeded', `Compacted history exceeds the available ${maxHistoryTokens}-token budget.`, false)
}

function unchanged(messages: ModelMessage[]): CompactionResult {
  return { version: COMPACTION_VERSION, compacted: false, messages }
}

function buildUnits(messages: ModelMessage[]): Unit[] {
  const units: Unit[] = []
  let i = 0
  while (i < messages.length) {
    const msg = messages[i]
    if (msg.role === 'assistant' && msg.toolCalls?.length) {
      const callIds = msg.toolCalls.map(call => call.id)
      const answered = new Set<string>()
      let j = i + 1
      while (j < messages.length && messages[j].role === 'tool') {
        const result = messages[j]
        if (result.role !== 'tool' || !callIds.includes(result.toolCallId)) break
        answered.add(result.toolCallId)
        j++
      }
      units.push({ start: i, end: j, pendingCallIds: callIds.filter(id => !answered.has(id)) })
      i = j
    } else {
      units.push({ start: i, end: i + 1, pendingCallIds: [] })
      i++
    }
  }
  return units
}

function unitTokens(messages: ModelMessage[], unit: Unit): number {
  return estimateMessagesTokens(messages.slice(unit.start, unit.end))
}

function buildSummary(messages: ModelMessage[], compacted: ModelMessage[]): string {
  const summary = summarizeMessages(messages, {
    goal: latestUserObjective(compacted) ?? latestUserObjective(messages),
  })
  const artifacts = new Set<string>()
  for (const message of compacted) {
    for (const match of message.content.matchAll(/artifact:[A-Za-z0-9_-]+/g)) artifacts.add(match[0])
  }
  return renderWorkingSummary(summary, [...artifacts])
}
