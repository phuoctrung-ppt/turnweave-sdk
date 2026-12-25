import type { Retry } from '../config/limits.ts'
import { ProviderError } from '../contracts/model.ts'

const TRANSIENT = new Set(['rate_limit', 'server', 'unavailable'])

/** The wait before the next attempt, or undefined when there should be none. `attempt` counts the retries made so far. */
export function retryDelay(error: unknown, attempt: number, { maxRetries, baseDelayMs, maxDelayMs }: Required<Retry>): number | undefined {
  if (!(error instanceof ProviderError) || !error.retryable || !TRANSIENT.has(error.code) || attempt >= maxRetries) return undefined
  if (error.retryAfterMs === undefined) return Math.min(baseDelayMs * 2 ** attempt, maxDelayMs)
  // Asking earlier than the provider allows would only fail again.
  return error.retryAfterMs <= maxDelayMs ? Math.max(0, error.retryAfterMs) : undefined
}
