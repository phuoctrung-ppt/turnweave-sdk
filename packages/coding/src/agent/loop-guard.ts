import type { LoopState, LoopStopReason } from './loop-state.js'

export interface LoopLimits {
  maxIterations?: number
  maxToolCalls?: number
  maxRepeatedToolSignature?: number
  maxConsecutiveErrors?: number
  /** Candidate answers rejected in a row with no tool call between them; 0 disables the limit. */
  maxConsecutiveRejections?: number
  maxRuntimeMs?: number
}

export interface LoopGuardResult {
  ok: boolean
  reason?: LoopStopReason
}

/**
 * Runtime is effectively unbounded by default (~7 days): long tasks are stopped
 * by iteration/tool limits or the user, not by wall-clock time.
 */
const DEFAULT_MAX_RUNTIME_MS = 600_000_000

const DEFAULT_LIMITS: Required<LoopLimits> = {
  maxIterations: 1000,
  maxToolCalls: 5000,
  maxRepeatedToolSignature: 100,
  maxConsecutiveErrors: 50,
  maxConsecutiveRejections: 3,
  maxRuntimeMs: DEFAULT_MAX_RUNTIME_MS,
}

export function resolveLimits(limits?: LoopLimits): Required<LoopLimits> {
  const resolved = {
    maxIterations: limits?.maxIterations ?? DEFAULT_LIMITS.maxIterations,
    maxToolCalls: limits?.maxToolCalls ?? DEFAULT_LIMITS.maxToolCalls,
    maxRepeatedToolSignature: limits?.maxRepeatedToolSignature ?? DEFAULT_LIMITS.maxRepeatedToolSignature,
    maxConsecutiveErrors: limits?.maxConsecutiveErrors ?? DEFAULT_LIMITS.maxConsecutiveErrors,
    maxConsecutiveRejections: limits?.maxConsecutiveRejections ?? DEFAULT_LIMITS.maxConsecutiveRejections,
    maxRuntimeMs: limits?.maxRuntimeMs ?? DEFAULT_LIMITS.maxRuntimeMs,
  }
  for (const [name, value] of Object.entries(resolved)) {
    if (value !== Infinity && (!Number.isSafeInteger(value) || value < 0)) {
      throw new RangeError(`Invalid loop limit ${name}: expected a nonnegative safe integer or Infinity`)
    }
  }
  return resolved
}

export class LoopGuard {
  private readonly resolved: Required<LoopLimits>

  constructor(limits: LoopLimits = {}) {
    this.resolved = resolveLimits(limits)
  }

  check(state: LoopState, now: number = Date.now()): LoopGuardResult {
    const resolved = this.resolved
    if (Number.isFinite(resolved.maxIterations) && state.iteration >= resolved.maxIterations) {
      return { ok: false, reason: 'max_iterations' }
    }
    if (Number.isFinite(resolved.maxToolCalls) && state.toolCallCount >= resolved.maxToolCalls) {
      return { ok: false, reason: 'max_tool_calls' }
    }
    if (Number.isFinite(resolved.maxConsecutiveErrors) && state.consecutiveErrors >= resolved.maxConsecutiveErrors) {
      return { ok: false, reason: 'max_consecutive_errors' }
    }
    if (Number.isFinite(resolved.maxRuntimeMs) && now - state.startedAt >= resolved.maxRuntimeMs) {
      return { ok: false, reason: 'timeout' }
    }
    if (Number.isFinite(resolved.maxRepeatedToolSignature) && resolved.maxRepeatedToolSignature > 0) {
      if (state.repeatedToolCalls >= resolved.maxRepeatedToolSignature) {
        return { ok: false, reason: 'repeated_tool_call' }
      }
    }
    return { ok: true }
  }
}

export class LoopLimitError extends Error {
  constructor(readonly reason: LoopStopReason) { super(`Task allowance exhausted: ${reason}`); this.name = 'LoopLimitError' }
}
export interface TaskAllowance {
  readonly deadlineAt: number
  reserveRequest(): void
  reserveTool(): void
  flush(): Promise<void>
}
