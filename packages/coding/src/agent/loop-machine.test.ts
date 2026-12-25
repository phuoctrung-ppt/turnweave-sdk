import { describe, it, expect } from 'vitest'
import { createInitialLoopState } from './loop-state.js'
import { LoopMachine } from './loop-machine.js'
import { LoopGuard, resolveLimits } from './loop-guard.js'

describe('LoopMachine', () => {
  it('allows valid transitions and rejects invalid ones', () => {
    const state = createInitialLoopState()
    const orchestrator = new LoopMachine(state)
    orchestrator.move('understanding')
    expect(state.name).toBe('understanding')
    expect(() => orchestrator.move('done')).toThrow()
  })

  it('stops only once and records the reason', () => {
    const state = createInitialLoopState()
    const orchestrator = new LoopMachine(state)
    orchestrator.move('understanding')
    orchestrator.stop('aborted')
    orchestrator.stop('timeout')
    expect(state.name).toBe('stopped')
    expect(state.stopReason).toBe('aborted')
  })

  it('publishes the stopped phase before the stop event', () => {
    const state = createInitialLoopState()
    const events: string[] = []
    const orchestrator = new LoopMachine(state, {
      onPhase: next => events.push(`phase:${next}`),
      onStopped: reason => events.push(`stopped:${reason}`),
    })
    orchestrator.move('understanding')
    orchestrator.stop('timeout')
    orchestrator.stop('aborted')
    expect(events).toEqual(['phase:understanding', 'phase:stopped', 'stopped:timeout'])
  })

  it('reports guard and deadline stop reasons', () => {
    const state = createInitialLoopState()
    const guard = new LoopGuard(resolveLimits({ maxIterations: 1 }))
    state.iteration = 1
    const orchestrator = new LoopMachine(state, { guard, deadlineAt: Date.now() + 10000 })
    expect(orchestrator.check(true)).toBe('max_iterations')
  })
})
