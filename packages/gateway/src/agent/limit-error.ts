export type LimitErrorCode = 'max_rounds' | 'max_tool_calls' | 'max_output_tokens' | 'repetition' | 'deadline'

/** The turn went past one of its `limits`, or the model repeated itself without end. */
export class LimitError extends Error {
  constructor(
    readonly code: LimitErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'LimitError'
  }
}
