import { describe, it, expect } from 'vitest'
import { decodeJournal, encodeEvent } from './journal.js'

describe('encodeEvent', () => {
  it('writes one JSON object per line', () => {
    const line = encodeEvent({ type: 'message', message: { role: 'user', content: 'hi' } }, [])

    expect(line.endsWith('\n')).toBe(true)
    expect(line.slice(0, -1).includes('\n')).toBe(false)
    expect(JSON.parse(line)).toEqual({ type: 'message', message: { role: 'user', content: 'hi' } })
  })

  it('redacts secrets before they reach the file', () => {
    const line = encodeEvent(
      { type: 'message', message: { role: 'user', content: 'key sk-secret-123' } },
      ['sk-secret-123'],
    )

    expect(line).not.toContain('sk-secret-123')
    expect(line).toContain('[REDACTED]')
  })
})

describe('decodeJournal', () => {
  it('ignores a truncated final line and reports it', () => {
    const raw = '{"type":"session-start","at":"t"}\n{"type":"message","mess'

    const result = decodeJournal(raw)

    expect(result.events).toEqual([{ type: 'session-start', at: 't' }])
    expect(result.truncatedTail).toBe(true)
  })

  it('rejects corruption in the middle of the file with the line number', () => {
    const raw = '{"type":"session-start","at":"t"}\nnot json\n{"type":"session-end","at":"t"}\n'

    expect(() => decodeJournal(raw)).toThrow('line 2')
  })
})
