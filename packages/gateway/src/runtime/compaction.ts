import { TokenEstimate, budget, sizeOf, split, transcript, withSummary } from '../agent/compaction.ts'
import { assertPairs } from '../agent/history.ts'
import { addUsage } from '../agent/usage.ts'
import type { GatewayEvent } from '../contracts/events.ts'
import type { CompactInput, CompactResult } from '../contracts/gateway.ts'
import type { ModelMessage, ModelUsage } from '../contracts/model.ts'
import { COMPACTION_MESSAGES } from '../messages/compaction.ts'
import type { Reply } from './model-request.ts'

/** For `compact` when no longest request is known. */
const TRANSCRIPT_BYTES = 200_000

type RequestReply = (
  asked: { messages: ModelMessage[]; tools: []; maxOutputTokens?: number },
  round: number,
  signal: AbortSignal,
) => AsyncGenerator<GatewayEvent, Reply>

export function compaction(requestReply: RequestReply) {
  async function summarize(older: readonly ModelMessage[], maxBytes: number, signal: AbortSignal, focus?: string) {
    const events = requestReply(
      {
        messages: [
          { role: 'system', content: COMPACTION_MESSAGES.instructions },
          { role: 'user', content: COMPACTION_MESSAGES.request(transcript(older, maxBytes), focus) },
        ],
        tools: [],
      },
      0,
      signal,
    )
    for (;;) {
      const next = await events.next()
      if (!next.done) continue
      const text = next.value.text.trim()
      if (!text || next.value.pending.length) throw new Error(COMPACTION_MESSAGES.noSummary)
      return { text, usage: next.value.usage }
    }
  }

  async function compact({ messages: given, focus, signal = new AbortController().signal }: CompactInput): Promise<CompactResult> {
    const messages = structuredClone([...given])
    assertPairs(messages)
    signal.throwIfAborted()
    const estimate = new TokenEstimate()
    const beforeTokens = estimate.of(sizeOf(messages))
    const { older, kept, replaced } = split(messages, 0)
    if (!replaced) return { messages, summarized: false, beforeTokens, afterTokens: beforeTokens, usage: {} }
    const { text, usage } = await summarize(older, TRANSCRIPT_BYTES, signal, focus)
    const shorter = withSummary(text, kept)
    const afterTokens = estimate.of(sizeOf(shorter))
    if (afterTokens >= beforeTokens) return { messages, summarized: false, beforeTokens, afterTokens: beforeTokens, usage }
    return { messages: shorter, summarized: true, beforeTokens, afterTokens, usage }
  }

  /** Whatever goes wrong with the summary, the turn goes on: the request may still be short enough. */
  async function* shortenHistory(
    max: number,
    messages: ModelMessage[],
    fixed: number,
    estimate: TokenEstimate,
    signal: AbortSignal,
    summaries: boolean,
    usage: ModelUsage | undefined,
    update: (result: { messages: ModelMessage[]; summaries: boolean; usage?: ModelUsage }) => void,
  ): AsyncGenerator<GatewayEvent> {
    const size = fixed + sizeOf(messages)
    const beforeTokens = estimate.of(size)
    if (beforeTokens <= max) return
    const bounds = budget(size, beforeTokens, max)
    const { older, kept, shortened, replaced } = split(messages, bounds.recent)
    let result = shortened
    let summarized = false
    const least = sizeOf(shortened)
    if (summaries && fixed + least > bounds.enough && replaced >= bounds.worth) {
      try {
        const summary = await summarize(older, bounds.transcript, signal)
        usage = addUsage(usage, summary.usage)
        const shorter = withSummary(summary.text, kept)
        summarized = sizeOf(shorter) < least
        if (summarized) result = shorter
      } catch {
        signal.throwIfAborted()
      }
      // Asking again in every round would cost much and hardly end better.
      summaries = summarized
    }
    const after = fixed + sizeOf(result)
    if (after >= size) {
      update({ messages, summaries, usage })
      return
    }
    messages = result
    update({ messages, summaries, usage })
    yield { type: 'compaction', summarized, beforeTokens, afterTokens: estimate.of(after) }
  }

  return { compact, shortenHistory }
}
