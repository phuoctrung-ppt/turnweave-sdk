import { describe, it, expect } from 'vitest'
import { canTransition, createInitialLoopState } from './loop-state.js'

describe('Loop state machine', () => {
  it('creates initial state at prompt_received', () => {
    const state = createInitialLoopState(123)
    expect(state.name).toBe('prompt_received')
    expect(state.iteration).toBe(0)
    expect(state.startedAt).toBe(123)
  })

  it('allows valid transitions', () => {
    expect(canTransition('prompt_received', 'understanding')).toBe(true)
    expect(canTransition('executing', 'observing')).toBe(true)
    expect(canTransition('observing', 'verifying')).toBe(true)
    expect(canTransition('verifying', 'reviewing')).toBe(true)
    expect(canTransition('reviewing', 'completing')).toBe(true)
    expect(canTransition('completing', 'done')).toBe(true)
    expect(canTransition('completing', 'executing')).toBe(true)
  })

  it('rejects invalid transitions', () => {
    expect(canTransition('done', 'executing')).toBe(false)
    expect(canTransition('stopped', 'done')).toBe(false)
    expect(canTransition('prompt_received', 'done')).toBe(false)
  })
})
it('enforces transition graph instead of assigning arbitrary states',async()=>{
  const {transitionLoopState}=await import('./loop-state.js')
  const state=createInitialLoopState()
  expect(()=>transitionLoopState(state,'done')).toThrow('Invalid loop transition')
  expect(state.name).toBe('prompt_received')
  transitionLoopState(state,'understanding')
  expect(state.name).toBe('understanding')
})
