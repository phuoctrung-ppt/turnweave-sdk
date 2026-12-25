import { describe, expect, it } from 'vitest'
import { createTurn, resumeStoppedTurn } from './active-turn.js'
import { recordToolSignature } from './loop-state.js'

describe('resumeStoppedTurn', () => {
  function stoppedTurn() {
    const turn = createTurn({ goal: 'g' })
    turn.state.name = 'stopped'
    turn.state.stopReason = 'repeated_tool_call'
    turn.stage = 'verify'
    recordToolSignature(turn.state, 'same'); recordToolSignature(turn.state, 'same')
    turn.rejections = 3
    return turn
  }

  it('returns to preparation when no execution contract exists', () => {
    const turn = stoppedTurn()
    resumeStoppedTurn(turn)
    expect(turn).toMatchObject({ stage: 'preparation', state: { name: 'understanding', stopReason: undefined, repeatedToolCalls: 0 }, rejections: 0 })
  })

  it('resumes execution when a contract exists', () => {
    const turn = stoppedTurn()
    turn.controller.prepare({ goal: 'g', taskKind: 'analysis', criteria: [{ id: 'c1', text: 'x' }], steps: [{ id: 's1', text: 'y' }], verificationStrategy: 'v' })
    resumeStoppedTurn(turn)
    expect(turn).toMatchObject({ stage: 'execution', state: { name: 'executing' }, pendingPrompt: undefined })
  })

  it('drops a queued recheck when the turn resumes', () => {
    const turn = stoppedTurn()
    turn.recheck = { id: 'recheck-1', name: 'run_command', arguments: { command: 'npm test' } }
    resumeStoppedTurn(turn)
    expect(turn.recheck).toBeUndefined()
  })

  it('refuses other stop reasons', () => {
    const turn = stoppedTurn()
    turn.state.stopReason = 'max_iterations'
    expect(() => resumeStoppedTurn(turn)).toThrow()
  })
})
