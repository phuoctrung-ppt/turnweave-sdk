import type { ModelMessage, ModelToolSpec } from '../contracts/model.ts'
import { COMPACTION_MESSAGES as MSG } from '../messages/compaction.ts'

/** Makes the history shorter before a request gets too long for the model. */
export interface Compaction<C> {
  /**
   * The longest request, in tokens. Leave room for the reply: about 80% of the context window of the model. A function is asked at the
   * start of every turn, and `undefined` turns compaction off for that turn.
   */
  maxInputTokens: number | ((ctx: C) => number | undefined)
}

/** The newest exchanges stay as they are, up to this share of the longest request. */
const RECENT_SHARE = 0.25
/** Removing old tool results is enough when the request then has at most this share. Otherwise the next round would be too long again. */
const ENOUGH_SHARE = 0.5
/** A summary costs a request, so it has to replace at least this share. */
const WORTH_SHARE = 0.1
/** Shorter results stay: the note in their place would save nothing. */
const LEAST_RESULT_BYTES = 400
/** Cautious: mostly between 3 and 4, for code as well as for languages with accents. */
export const BYTES_PER_TOKEN = 3
const MOST_BYTES_PER_TOKEN = 8

const bytes = (text: string) => Buffer.byteLength(text)

/** Approximate vision input by 32px patches. A provider total still wins when available. */
export function imageTokens(messages: readonly ModelMessage[]): number {
  let tokens = 0
  for (const message of messages) {
    if (message.role !== 'user') continue
    for (const image of message.images ?? []) {
      const patches = Math.ceil(image.width / 32) * Math.ceil(image.height / 32)
      tokens += Number.isFinite(patches) && patches > 0 ? Math.min(patches, 4096) : 1
    }
  }
  return tokens
}

export function sizeOf(messages: readonly ModelMessage[], tools: readonly ModelToolSpec[] = []): number {
  let size = imageTokens(messages) * BYTES_PER_TOKEN + (tools.length ? bytes(JSON.stringify(tools)) : 0)
  for (const message of messages) {
    size += bytes(message.content)
    if (message.role !== 'assistant') continue
    if (message.toolCalls) size += bytes(JSON.stringify(message.toolCalls))
    if (message.providerState) size += bytes(JSON.stringify(message.providerState.data) ?? '')
  }
  return size
}

/** Tokens of a request by its size. It learns from what the provider reports, because no tokenizer is at hand. */
export class TokenEstimate {
  private known?: { size: number; tokens: number }

  learn(size: number, tokens: number | undefined): void {
    // Some servers report 0, or leave out what they had in their cache.
    if (tokens && size) this.known = { size, tokens: Math.max(tokens, size / MOST_BYTES_PER_TOKEN) }
  }

  of(size: number): number {
    if (!this.known) return Math.ceil(size / BYTES_PER_TOKEN)
    const { size: before, tokens } = this.known
    return Math.ceil(size >= before ? tokens + (size - before) / BYTES_PER_TOKEN : (tokens * size) / before)
  }
}

export interface Split {
  /** What a summary has to tell. It holds the question that is being answered too, because the work makes no sense without it. */
  older: ModelMessage[]
  /** The bytes that a summary would replace. */
  replaced: number
  /** What stays word for word: the question that is being answered and the newest exchanges. */
  kept: ModelMessage[]
  /** The whole history, with a note in place of each long result that is not among the newest. */
  shortened: ModelMessage[]
}

/** Splits a history without separating a tool call from its results. The last exchange always stays, because the model may not have seen it. */
export function split(messages: readonly ModelMessage[], recentBytes: number): Split {
  let cut = messages.length
  let size = 0
  while (cut > 0) {
    let start = cut - 1
    while (start > 0 && messages[start].role === 'tool') start--
    size += sizeOf(messages.slice(start, cut))
    if (cut < messages.length && size > recentBytes) break
    cut = start
  }
  // An answered question is history like any other.
  const answering = messages.at(-1)?.role !== 'assistant'
  const older = messages.slice(0, cut)
  const question = answering && !messages.slice(cut).some(isQuestion) ? older.filter(isQuestion).slice(-1) : []
  return {
    older,
    replaced: sizeOf(older) - sizeOf(question),
    kept: [...question, ...messages.slice(cut)],
    shortened: messages.map((message, index) => (index < cut ? withoutResult(message) : message)),
  }
}

const isQuestion = (message: ModelMessage) => message.role === 'user' && !message.internal

function withoutResult(message: ModelMessage): ModelMessage {
  if (message.role !== 'tool' || bytes(message.content) < LEAST_RESULT_BYTES) return message
  return { ...message, content: MSG.resultRemoved(message.toolName, message.toolSuccess !== false) }
}

/** The history that goes on from a summary. Some models insist that user and assistant take turns. */
export function withSummary(summary: string, kept: readonly ModelMessage[]): ModelMessage[] {
  const messages: ModelMessage[] = [{ role: 'user', content: MSG.summary(summary), internal: true }]
  if (kept[0]?.role !== 'assistant') messages.push({ role: 'assistant', content: MSG.understood, internal: true })
  return [...messages, ...kept]
}

/** Sizes in bytes, taken from a request that has `size` bytes and `tokens` tokens. */
export function budget(size: number, tokens: number, maxTokens: number) {
  const max = (size * maxTokens) / tokens
  return { recent: max * RECENT_SHARE, enough: max * ENOUGH_SHARE, worth: max * WORTH_SHARE, transcript: max * ENOUGH_SHARE }
}

/** The conversation as text, because servers refuse tool messages in a request without tools. */
export function transcript(messages: readonly ModelMessage[], maxBytes: number): string {
  let text = ''
  for (const most of [4_000, 1_000, 200]) {
    text = messages.map(message => written(message, most)).join('\n\n')
    if (bytes(text) <= maxBytes) return text
  }
  // A character has at most three bytes per unit of length.
  return shorten(text, Math.floor(maxBytes / 3))
}

function written(message: ModelMessage, most: number): string {
  // What the user wrote matters most, so more of it stays.
  if (message.role === 'user') return `${MSG.user}\n${shorten(message.content, most * 4)}`
  if (message.role === 'tool') return `${MSG.result(message.toolName, message.toolSuccess !== false)}\n${shorten(message.content, most)}`
  const calls = message.role === 'assistant' ? (message.toolCalls ?? []) : []
  return [
    MSG.assistant,
    ...(message.content ? [shorten(message.content, most * 2)] : []),
    ...calls.map(({ name, arguments: input }) => MSG.call(name, shorten(JSON.stringify(input), most))),
  ].join('\n')
}

/** Leaves out the middle. */
function shorten(text: string, most: number): string {
  if (text.length <= most) return text
  const head = Math.floor(most / 3)
  return `${text.slice(0, head)}\n${MSG.leftOut(text.length - most)}\n${text.slice(text.length - (most - head))}`
}
