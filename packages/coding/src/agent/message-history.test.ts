import { describe, it, expect } from 'vitest'
import { MessageHistory } from './message-history.js'

describe('MessageHistory', () => {
  it('keeps the system prompt first and exposes the body without copying objects', () => {
    const history = new MessageHistory('system v1')
    const user = { role: 'user' as const, content: 'hi' }
    history.append(user)
    expect(history.all()[0]).toEqual({ role: 'system', content: 'system v1' })
    expect(history.body()[0]).toBe(user)
    history.setSystem('system v2')
    expect(history.all()[0].content).toBe('system v2')
    expect(history.body()[0]).toBe(user)
  })

  it('publishes a message as a new object without the internal flag', () => {
    const history = new MessageHistory('s')
    const draft = { role: 'assistant' as const, content: 'answer', internal: true }
    history.append(draft)
    history.publish(1)
    expect(history.all()[1]).toEqual({ role: 'assistant', content: 'answer' })
    expect(history.all()[1]).not.toBe(draft)
    expect(draft.internal).toBe(true)
  })

  it('drops trailing messages matching a predicate but never the system prompt', () => {
    const history = new MessageHistory('s')
    history.append({ role: 'user', content: 'keep' })
    history.append({ role: 'user', content: 'drop', internal: true })
    history.append({ role: 'assistant', content: '', internal: true })
    history.dropTrailing(message => message.internal === true)
    expect(history.body()).toEqual([{ role: 'user', content: 'keep' }])
    history.dropTrailing(() => true)
    expect(history.all()).toHaveLength(1)
  })

  it('finds the latest real goal, skipping runtime continuations', () => {
    const history = new MessageHistory('s')
    expect(history.latestGoal()).toBe('')
    history.append({ role: 'user', content: 'Fix the bug', retrievalQuery: 'bug in parser' })
    history.append({ role: 'user', content: '[report]', retrievalQuery: '' })
    expect(history.latestGoal()).toBe('bug in parser')
  })

  it('reports unpaired tool calls', () => {
    const history = new MessageHistory('s')
    history.append({ role: 'assistant', content: '', toolCalls: [{ id: 'a', name: 'read_file', arguments: {} }] })
    expect(history.hasUnpairedToolCalls()).toBe(true)
    expect(() => history.assertPairedToolHistory()).toThrow('Unpaired tool history')
    history.append({ role: 'tool', toolCallId: 'a', toolName: 'read_file', content: 'ok' })
    expect(history.hasUnpairedToolCalls()).toBe(false)
  })

  it('replaces the body and keeps the system prompt', () => {
    const history = new MessageHistory('s')
    history.append({ role: 'user', content: 'old' })
    history.replaceBody([{ role: 'user', content: 'new' }])
    expect(history.all()).toEqual([{ role: 'system', content: 's' }, { role: 'user', content: 'new' }])
  })
})
