import { describe, it, expect } from 'vitest'
import { resolveSecret, redact } from './secrets.js'

describe('resolveSecret', () => {
  it('reads the key from the named environment variable', () => {
    expect(resolveSecret({ GATEWAY_API_KEY: 'sk-test-123' }, 'GATEWAY_API_KEY')).toBe('sk-test-123')
  })

  it('names the variable, not a value, when it is missing', () => {
    expect(() => resolveSecret({}, 'GATEWAY_API_KEY')).toThrow('GATEWAY_API_KEY')
  })
})

describe('redact', () => {
  it('replaces every occurrence of a secret before it reaches logs', () => {
    const text = 'Authorization: Bearer sk-test-123 (retry with sk-test-123)'

    const out = redact(text, ['sk-test-123'])

    expect(out).not.toContain('sk-test-123')
    expect(out).toContain('[REDACTED]')
  })

  it('leaves text unchanged when there is no secret to hide', () => {
    expect(redact('hello', [])).toBe('hello')
    expect(redact('hello', [''])).toBe('hello')
  })
})
