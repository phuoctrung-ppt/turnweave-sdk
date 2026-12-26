import { CONFIG_MESSAGES as MSG } from '../messages/config.ts'
import { ConfigError } from './schema.ts'

/**
 * Bounds of one turn. Past a bound on the whole turn the stream throws a `LimitError`. With `loop`, a turn that runs out of rounds or tool calls
 * ends with an answer that says what is done and what is open, and with the outcome `unfinished`.
 */
export interface Limits {
  /** Model requests, the one for the answer included. Default: 5. */
  maxRounds?: number
  /** Tool calls of all rounds together. None of the calls of a reply that goes over it runs; with `loop` those that still fit do. Default: 20. */
  maxToolCalls?: number
  /** Length of each reply, sent to the provider. Unset: the provider decides. */
  maxOutputTokens?: number
  /** What the model gets to read of each tool result. The rest is cut off, and the model is told. Default: 32768. */
  maxToolOutputBytes?: number
  /** Time for each `execute`. A tool that takes longer has failed, and the turn goes on. Default: 30000. */
  toolTimeoutMs?: number
  /** Time for the whole turn, that which the reader of the stream takes included. Unset: no bound but `signal`. */
  deadlineMs?: number
}

/** Asks the model again after a failure that is likely to pass, as long as nothing of the reply has reached the host. */
export interface Retry {
  /** Further attempts for each model request. Default: 2. */
  maxRetries?: number
  /** First wait, doubled for each further one, unless the provider names a wait. Default: 500. */
  baseDelayMs?: number
  /** Longest wait. When the provider asks for a longer one, the turn fails at once. Default: 8000. */
  maxDelayMs?: number
}

export type ResolvedLimits = Limits & Required<Pick<Limits, 'maxRounds' | 'maxToolCalls' | 'maxToolOutputBytes' | 'toolTimeoutMs'>>

/** Timers fire at once when they are set for longer. */
const LONGEST_TIMER = 2 ** 31 - 1

export function resolveLimits(limits: Limits): ResolvedLimits {
  const resolved = {
    maxRounds: limits.maxRounds ?? 5,
    maxToolCalls: limits.maxToolCalls ?? 20,
    maxOutputTokens: limits.maxOutputTokens,
    maxToolOutputBytes: limits.maxToolOutputBytes ?? 32_768,
    toolTimeoutMs: limits.toolTimeoutMs ?? 30_000,
    deadlineMs: limits.deadlineMs,
  }
  for (const [name, value] of Object.entries(resolved)) if (value !== undefined) check(`limits.${name}`, value, 1)
  return resolved
}

export function resolveRetry(retry: false | Retry): Required<Retry> {
  if (retry === false) return { maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 }
  const resolved = { maxRetries: retry.maxRetries ?? 2, baseDelayMs: retry.baseDelayMs ?? 500, maxDelayMs: retry.maxDelayMs ?? 8_000 }
  for (const [name, value] of Object.entries(resolved)) check(`retry.${name}`, value, 0)
  return resolved
}

export function check(name: string, value: number, least: number): void {
  const most = name.endsWith('Ms') ? LONGEST_TIMER : Number.MAX_SAFE_INTEGER
  if (!Number.isSafeInteger(value) || value < least || value > most) throw new ConfigError(MSG.invalidNumber(name, least, most))
}
