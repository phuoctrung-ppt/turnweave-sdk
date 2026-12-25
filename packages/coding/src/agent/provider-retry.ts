import { ProviderError } from '../contracts/model.js'

/** Automatic retry of a model request that failed before the reply was complete. */
export interface ProviderRetry {
  /** Retries after the first attempt; 0 disables retrying. */
  maxRetries: number
  /** First wait; each later wait doubles. */
  baseDelayMs: number
  /** Upper bound for any wait, including a provider Retry-After. */
  maxDelayMs: number
}

/** Session default: 2s, 4s, 8s, 16s, 32s (about a minute) before giving up. */
export const DEFAULT_PROVIDER_RETRY: ProviderRetry = { maxRetries: 5, baseDelayMs: 2_000, maxDelayMs: 60_000 }

const TRANSIENT = new Set(['rate_limit', 'server', 'unavailable'])

/**
 * Wait before retry number `attempt + 1`, or undefined when the error is not a
 * transient provider failure (rate limit, 5xx, dropped connection) or retries are used up.
 */
export function providerRetryDelay(error: unknown, attempt: number, retry: ProviderRetry): number | undefined {
  if (!(error instanceof ProviderError) || !error.retryable || !TRANSIENT.has(error.code)) return undefined
  if (attempt >= retry.maxRetries) return undefined
  const wait = error.retryAfterMs ?? retry.baseDelayMs * 2 ** attempt
  return Math.min(Math.max(0, wait), retry.maxDelayMs)
}
