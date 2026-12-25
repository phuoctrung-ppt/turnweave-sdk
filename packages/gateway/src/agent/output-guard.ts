// The provider is asked to keep to the output limit. This guard is for one that ignores it, and for a model that repeats one fragment
// until it reaches a limit.

import { AGENT_MESSAGES as MSG } from '../messages/agent.ts'
import { LimitError } from './limit-error.ts'

/** Generous, so that a provider which keeps to the limit stops first. */
const CHARS_PER_TOKEN = 6
/** Repetition is looked for once per this many new characters. */
const CHECK_EVERY = 1024
/** A loop must fill this whole tail of the text. */
const WINDOW = 2048
const MAX_PERIOD = 256

export class OutputGuard {
  private argumentChars = 0
  private textChars = 0
  private checkedAt = 0

  constructor(private readonly maxTokens?: number) {}

  /** Call with the whole text of the reply after each piece. */
  text(content: string): void {
    this.textChars = content.length
    this.checkLength()
    if (content.length - this.checkedAt < CHECK_EVERY) return
    this.checkedAt = content.length
    if (repeats(content)) throw new LimitError('repetition', MSG.repetition)
  }

  /** Call with each piece of the arguments of a tool call. */
  arguments(piece: string): void {
    this.argumentChars += piece.length
    this.checkLength()
  }

  private checkLength(): void {
    if (this.maxTokens !== undefined && this.textChars + this.argumentChars > this.maxTokens * CHARS_PER_TOKEN) {
      throw new LimitError('max_output_tokens', MSG.replyTooLong)
    }
  }
}

/** Whether the tail of the text is one unit of at most MAX_PERIOD characters, over and over. */
function repeats(text: string): boolean {
  if (text.length < WINDOW) return false
  const tail = text.slice(-WINDOW)
  for (let period = 1; period <= MAX_PERIOD; period++) if (tail.startsWith(tail.slice(period))) return true
  return false
}
