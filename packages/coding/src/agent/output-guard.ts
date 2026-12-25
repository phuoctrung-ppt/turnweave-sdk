// Bounds one model reply. Every request carries an output cap the adapters
// forward to the provider; this guard is the backstop for providers that ignore
// it and for degenerate streams that repeat one fragment until the cap.

/** JSON control replies (preparation, verify, review) are short. */
export const CONTROL_OUTPUT_TOKENS = 8192
/** Execution may write whole files through tool arguments. */
export const EXECUTION_OUTPUT_TOKENS = 32768

/** Generous chars-per-token bound: a provider that honours the cap stops first. */
const CHARS_PER_TOKEN = 6
/** Repetition is checked once per this many new characters of text. */
const CHECK_EVERY = 1024
/** A loop must fill this whole tail to count as degenerate. */
const WINDOW = 2048
const MAX_PERIOD = 256

export type OutputCut = 'length' | 'repetition'

/**
 * When the last WINDOW characters repeat one unit of at most MAX_PERIOD
 * characters, returns how much of `text` to keep: everything before the loop
 * plus one copy of the unit. Otherwise undefined.
 */
export function repetitionStart(text: string): number | undefined {
  if (text.length < WINDOW) return undefined
  const from = text.length - WINDOW
  for (let period = 1; period <= MAX_PERIOD; period++) {
    let i = from
    while (i + period < text.length && text[i] === text[i + period]) i++
    if (i + period < text.length) continue
    let start = from
    while (start > 0 && text[start - 1] === text[start - 1 + period]) start--
    return start + period
  }
  return undefined
}

export class OutputGuard {
  private textChars = 0
  private argChars = 0
  private checkedAt = 0
  /** Set when a repetition cut happened: the length of text worth keeping. */
  keep?: number

  constructor(private readonly maxTokens?: number) {}

  /** Call with the whole reply text after each text delta. */
  text(content: string): OutputCut | undefined {
    this.textChars = content.length
    if (this.exceeded()) return 'length'
    if (content.length - this.checkedAt < CHECK_EVERY) return undefined
    this.checkedAt = content.length
    this.keep = repetitionStart(content)
    return this.keep === undefined ? undefined : 'repetition'
  }

  /** Call with the length of each streamed tool-call argument fragment. */
  args(chars: number): OutputCut | undefined {
    this.argChars += chars
    return this.exceeded() ? 'length' : undefined
  }

  private exceeded(): boolean {
    return this.maxTokens !== undefined && this.textChars + this.argChars > this.maxTokens * CHARS_PER_TOKEN
  }
}
