import { describe, expect, it } from 'vitest'
import { commandFeedback } from './actions.js'

describe('commandFeedback', () => {
  it('maps text output to system feedback', () => {
    expect(commandFeedback({ kind: 'text', text: 'done' })).toEqual({ kind: 'system', text: 'done' })
  })

  it('maps error output to error feedback', () => {
    expect(commandFeedback({ kind: 'error', text: 'failed' })).toEqual({ kind: 'error', text: 'failed' })
  })

  it('does not create feedback for exit or no output', () => {
    expect(commandFeedback({ kind: 'exit' })).toBeUndefined()
    expect(commandFeedback(null)).toBeUndefined()
  })
})
