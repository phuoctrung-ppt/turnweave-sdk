export type LimitErrorCode = 'max_rounds' | 'max_tool_calls' | 'max_output_tokens' | 'repetition' | 'deadline' | 'no_progress'

/** The turn went past one of its `limits`, the model repeated itself without end, or its answers kept being held back by the `loop`. */
export class LimitError extends Error {
  constructor(
    readonly code: LimitErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'LimitError'
  }
}
