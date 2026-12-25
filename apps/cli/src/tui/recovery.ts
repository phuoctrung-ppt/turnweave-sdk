import { ProviderError } from '@turnweave/gateway'
import { RECOVERY_MESSAGES } from '@turnweave/coding'

export interface FailureView { code: string; message: string; action: string; retryable: boolean }
export function describeFailure(error: unknown): FailureView {
  const code = error instanceof ProviderError ? error.code : 'unknown'
  const actions = RECOVERY_MESSAGES.actions
  return { code, message: error instanceof Error ? error.message : String(error), action: actions[code] ?? RECOVERY_MESSAGES.fallback, retryable: error instanceof ProviderError && error.retryable }
}
export function retryDelayMs(attempt: number): number { return Math.min(30_000, 1000 * 2 ** Math.max(0, attempt)) }
