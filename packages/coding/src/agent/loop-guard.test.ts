import { describe, it, expect } from 'vitest'
import { LoopGuard } from './loop-guard.js'
import { createInitialLoopState, hashToolSignature, normalizeLoopState, recordToolSignature } from './loop-state.js'

describe('LoopGuard', () => {
  it('allows within limits', () => {
    const guard = new LoopGuard({ maxIterations: 10 })
    const state = createInitialLoopState(0)
    state.iteration = 5
    expect(guard.check(state, 0).ok).toBe(true)
  })

  it('stops at max iterations', () => {
    const guard = new LoopGuard({ maxIterations: 3 })
    const state = createInitialLoopState(0)
    state.iteration = 3
    expect(guard.check(state, 0)).toMatchObject({ ok: false, reason: 'max_iterations' })
  })

  it('stops at max tool calls', () => {
    const guard = new LoopGuard({ maxToolCalls: 2 })
    const state = createInitialLoopState(0)
    state.toolCallCount = 2
    expect(guard.check(state, 0)).toMatchObject({ ok: false, reason: 'max_tool_calls' })
  })

  it('stops at repeated tool call', () => {
    const guard = new LoopGuard({ maxRepeatedToolSignature: 3 })
    const state = createInitialLoopState(0)
    for (const signature of ['b', 'a', 'a']) recordToolSignature(state, signature)
    expect(guard.check(state, 0)).toMatchObject({ ok: true })
    recordToolSignature(state, 'a')
    expect(guard.check(state, 0)).toMatchObject({ ok: false, reason: 'repeated_tool_call' })
  })

  it('migrates legacy signature arrays to the trailing repeat count', () => {
    const legacy = { ...createInitialLoopState(0), repeatedToolCalls: undefined as unknown as number, lastToolSignatures: ['a', 'b', 'b'] }
    expect(normalizeLoopState(legacy)).toMatchObject({ lastToolSignature: hashToolSignature('b'), repeatedToolCalls: 2 })
    expect(normalizeLoopState(legacy)).not.toHaveProperty('lastToolSignatures')
  })

  it('stops at consecutive errors', () => {
    const guard = new LoopGuard({ maxConsecutiveErrors: 2 })
    const state = createInitialLoopState(0)
    state.consecutiveErrors = 2
    expect(guard.check(state, 0)).toMatchObject({ ok: false, reason: 'max_consecutive_errors' })
  })

  it('stops at timeout', () => {
    const guard = new LoopGuard({ maxRuntimeMs: 100 })
    const state = createInitialLoopState(0)
    expect(guard.check(state, 200)).toMatchObject({ ok: false, reason: 'timeout' })
  })
})