import { describe, expect, it } from 'vitest'
import { agentSuggestions, commandSuggestions, paletteSuggestions, InputHistory, type CommandChoice } from './input-state.js'

const choices: CommandChoice[] = [
  { name: 'help', description: 'Hiện danh sách lệnh', kind: 'builtin' },
  { name: 'reset', description: 'Bắt đầu context mới', kind: 'builtin' },
  { name: 'resume', description: 'Liệt kê hoặc nạp phiên', kind: 'builtin' },
  { name: 'plan', description: 'Khảo sát chỉ đọc', kind: 'workflow' },
]

const agents: CommandChoice[] = [
  { name: 'explorer', description: 'Khảo sát code', kind: 'agent' },
  { name: 'implementer', description: 'Sửa code', kind: 'agent' },
  { name: 'frontend-reviewer', description: 'Review UI', kind: 'agent' },
]

describe('commandSuggestions', () => {
  it('lists every choice for a bare slash', () => {
    expect(commandSuggestions('/', choices).map(c => c.name)).toEqual(['help', 'reset', 'resume', 'plan'])
  })

  it('filters by prefix, case-insensitively', () => {
    expect(commandSuggestions('/RE', choices).map(c => c.name)).toEqual(['reset', 'resume'])
  })

  it('returns nothing once the command has arguments or for plain text', () => {
    expect(commandSuggestions('/resume ', choices)).toEqual([])
    expect(commandSuggestions('hello', choices)).toEqual([])
  })

  it('does not consume ordinary prompts or history navigation outside a palette', () => {
    expect(commandSuggestions('reset', choices)).toEqual([])
    expect(commandSuggestions('', choices)).toEqual([])
    expect(commandSuggestions('Khảo sát', choices)).toEqual([])
  })

  it('searches palette names and descriptions without a slash with stable ranking', () => {
    expect(paletteSuggestions('re', choices).map(c => c.name)).toEqual(['reset', 'resume'])
    expect(paletteSuggestions('ks', choices).map(c => c.name)).toContain('plan')
    expect(paletteSuggestions('chỉ đọc', choices).map(c => c.name)).toEqual(['plan'])
    expect(paletteSuggestions('', choices)).toEqual(choices)
  })
})

describe('agentSuggestions', () => {
  it('lists every built-in and custom agent for a bare @', () => {
    expect(agentSuggestions('@', agents).map(c => c.name)).toEqual(['explorer', 'implementer', 'frontend-reviewer'])
  })

  it('filters by prefix and stops after the agent name', () => {
    expect(agentSuggestions('@im', agents).map(c => c.name)).toEqual(['implementer'])
    expect(agentSuggestions('@front', agents).map(c => c.name)).toEqual(['frontend-reviewer'])
    expect(agentSuggestions('@explorer ', agents)).toEqual([])
  })
})

describe('InputHistory', () => {
  it('walks back through records and restores the draft', () => {
    const history = new InputHistory()
    history.record('first')
    history.record('second')

    expect(history.previous('dra')).toBe('second')
    expect(history.previous('second')).toBe('first')
    expect(history.previous('first')).toBeUndefined()
    expect(history.next()).toBe('second')
    expect(history.next()).toBe('dra')
    expect(history.next()).toBeUndefined()
  })

  it('ignores blank input and consecutive duplicates', () => {
    const history = new InputHistory()
    history.record('  ')
    history.record('same')
    history.record('same')

    expect(history.previous('')).toBe('same')
    expect(history.previous('same')).toBeUndefined()
  })

  it('does nothing when empty', () => {
    expect(new InputHistory().previous('x')).toBeUndefined()
  })
})

describe('InputHistory.mergeLoaded', () => {
  it('puts loaded entries before this session without moving the cursor off the current entry', () => {
    const history = new InputHistory()
    history.record('session-1')
    history.record('session-2')
    expect(history.previous('draft')).toBe('session-2')
    history.mergeLoaded(['old-1', 'old-2', 42, ''])
    expect(history.entries()).toEqual(['old-1', 'old-2', 'session-1', 'session-2'])
    expect(history.previous('ignored')).toBe('session-1')
    expect(history.previous('ignored')).toBe('old-2')
    expect(history.next()).toBe('session-1')
  })
})
