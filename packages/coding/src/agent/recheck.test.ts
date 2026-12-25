import { describe, it, expect } from 'vitest'
import { shouldRecheck } from './recheck.js'

const failed = { command: 'npm test', passed: false, durationMs: 1_000, revision: 1 }
const base = { lastCheck: failed, revision: 2, edited: true, allowed: () => true }

describe('shouldRecheck', () => {
  it('returns the command when every condition holds', () => {
    expect(shouldRecheck(base)).toBe('npm test')
  })

  it('still qualifies at exactly 30 seconds', () => {
    expect(shouldRecheck({ ...base, lastCheck: { ...failed, durationMs: 30_000 } })).toBe('npm test')
  })

  it.each([
    ['no check ran', { lastCheck: undefined }],
    ['the check passed', { lastCheck: { ...failed, passed: true } }],
    ['the check took over 30 seconds', { lastCheck: { ...failed, durationMs: 30_001 } }],
    ['the check already ran on this revision', { revision: 1 }],
    ['nothing was edited', { edited: false }],
    ['the policy does not allow it unattended', { allowed: () => false }],
  ])('returns undefined when %s', (_name, override) => {
    expect(shouldRecheck({ ...base, ...override })).toBeUndefined()
  })

  it.each([
    'npx vitest run -u', 'npx jest --updateSnapshot', 'npx vitest run --update', 'npx eslint --fix .', 'npx eslint --fix-dry-run .',
    'npm run lint -- --fix', 'npx prettier --write .', 'npm test -- -u',
  ])('never repeats a check that rewrites files: %s', command => {
    expect(shouldRecheck({ ...base, lastCheck: { ...failed, command } })).toBeUndefined()
  })

  it.each(['npx vitest run', 'npm test -- --unit', 'npx vitest run src/a-u/x.test.ts', 'npm run typecheck && npm test'])('still repeats %s', command => {
    expect(shouldRecheck({ ...base, lastCheck: { ...failed, command } })).toBe(command)
  })

  it('asks the policy about the exact command', () => {
    const asked: string[] = []
    shouldRecheck({ ...base, allowed: command => { asked.push(command); return true } })
    expect(asked).toEqual(['npm test'])
  })
})
