import { transitionLoopState, type LoopState, type LoopStateName, type LoopStopReason } from './loop-state.js'
import type { LoopGuard } from './loop-guard.js'

export interface LoopMachineOptions {
  guard?: LoopGuard
  deadlineAt?: number
  timedOut?: () => boolean
  signal?: AbortSignal
  onPhase?: (next: LoopStateName) => void
  onStopped?: (reason: LoopStopReason, iteration: number, toolCallCount: number) => void
}

/** Validated state transitions plus the single place that decides whether a run must stop. */
export class LoopMachine {
  private readonly deadlineAt: number

  constructor(private readonly state: LoopState, private readonly options: LoopMachineOptions = {}) {
    this.deadlineAt = options.deadlineAt ?? Number.POSITIVE_INFINITY
  }

  move(next: LoopStateName): void {
    if (this.state.name === next) return
    transitionLoopState(this.state, next)
    this.options.onPhase?.(next)
  }

  /** Stop once: record the reason, publish the 'stopped' phase, then the stop event. */
  stop(reason: LoopStopReason): void {
    if (this.state.name === 'stopped') return
    this.state.stopReason = reason
    this.move('stopped')
    this.options.onStopped?.(reason, this.state.iteration, this.state.toolCallCount)
  }

  /** `beforeRequest` also enforces the iteration limit; tool reservations only count tool calls. */
  check(beforeRequest = false): LoopStopReason | undefined {
    if (this.options.signal?.aborted) return this.options.timedOut?.() ? 'timeout' : 'aborted'
    if (Date.now() >= this.deadlineAt) return 'timeout'
    if (!this.options.guard) return undefined
    const result = this.options.guard.check(beforeRequest ? this.state : { ...this.state, iteration: 0 })
    return result.ok ? undefined : result.reason
  }
}

/** Thrown inside a run when the machine reports a stop reason; the run loop converts it to a stop. */
export class LoopInterrupted extends Error {
  constructor(readonly reason: LoopStopReason) { super(reason) }
}
