import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { detectCheckCommand } from './project-checks.js'
import { isEligibleCheckCommand } from './command-eligibility.js'

describe('detectCheckCommand', () => {
  let root: string
  const project = (scripts: Record<string, string> | undefined, lockfile?: string) => {
    root = mkdtempSync(join(tmpdir(), 'project-checks-'))
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'p', ...(scripts && { scripts }) }))
    if (lockfile) writeFileSync(join(root, lockfile), '')
    return root
  }
  afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }) })

  it.each([
    [{ typecheck: 'tsc --noEmit', test: 'vitest run', build: 'vite build' }, undefined, 'npm run typecheck && npm test'],
    [{ test: 'vitest run' }, undefined, 'npm test'],
    [{ typecheck: 'tsc --noEmit' }, undefined, 'npm run typecheck'],
    [{ typecheck: 'tsc', test: 'jest' }, 'pnpm-lock.yaml', 'pnpm run typecheck && pnpm test'],
    [{ test: 'jest' }, 'yarn.lock', 'yarn test'],
    [{ test: 'echo "Error: no test specified" && exit 1' }, undefined, undefined],
    [{ build: 'vite build' }, undefined, undefined],
    [undefined, undefined, undefined],
  ])('scripts %j with %s give %s', (scripts, lockfile, expected) => {
    const command = detectCheckCommand(project(scripts, lockfile))
    expect(command).toBe(expected)
    if (command) expect(isEligibleCheckCommand(command)).toBe(true)
  })

  it('returns undefined without a readable package.json', () => {
    root = mkdtempSync(join(tmpdir(), 'project-checks-'))
    expect(detectCheckCommand(root)).toBeUndefined()
    writeFileSync(join(root, 'package.json'), '{ broken')
    expect(detectCheckCommand(root)).toBeUndefined()
  })
})
