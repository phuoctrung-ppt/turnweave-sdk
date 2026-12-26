import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { detectCheckCommand, isCheckCommand } from '@turnweave/coding'

const isCheck = (command: string) => isCheckCommand(command, '/repo')

describe('isCheckCommand', () => {
  it.each([
    'npm test',
    'npm run build',
    'npm run test:unit',
    'npm run format:check',
    'pnpm lint',
    'npx vitest run src/a.test.ts',
    "npx vitest run 'src/a b.test.ts' && tsc --noEmit",
    'npx prettier --check .',
    'node --test',
    'node --import=tsx --test test/a.ts',
    'node --import tsx --test test/a.ts',
    'tsx --test test/*.test.ts',
    'node_modules/.bin/prettier --check src/a.ts',
    './node_modules/.bin/vitest run',
    'XDG_CONFIG_HOME="$PWD/.agents/test config" npm test',
    'python -m pytest -v',
    'uv run pytest',
    'cargo test',
    'go test -v ./...',
    'make test',
    './gradlew test',
    'git diff --check',
    'CI=1 npm test',
    'npm run typecheck && npm test',
    'npm test 2>&1',
    'npm run lint 2>&1 && npm test 2>&1',
    'cd packages/a && npm test',
    'cd /repo && npm test',
  ])('accepts %s', command => expect(isCheck(command)).toBe(true))

  it.each([
    '',
    'ls -la',
    'echo npm test',
    'cd src',
    'cd /other && npm test',
    'cd ../other && npm test',
    // They hide a failure.
    'npm test | tail -5',
    'npm test || true',
    'npm test; echo done',
    'npm test &',
    'npm test && rm -rf dist',
    'npm test && echo ok',
    'npm test &&',
    'npm test > out.txt',
    'npm test $(echo x)',
    'npm test $UNSET',
    'A="$(ls)" npm test',
    'A=`ls` npm test',
    'A="$B" npm test $C',
    'A=1; npm test',
    'node --import tsx src/a.ts --test',
    'node --require --help --test',
    'npm test\nls',
    "npm test '",
    // They test nothing.
    'npm test --help',
    'tsc --version',
    'tsc -v',
    "npm test '--dry-run'",
    'npm test -- --listTests=true',
    'jest --passWithNoTests',
    'npm run test --if-present',
    'pytest --collect-only',
    'pytest --co',
    'npx vitest list',
    'cargo test --no-run',
    'make test -n',
    'make check -qn',
    'go test -n ./...',
    'npx prettier --write .',
    'npm run tester',
    'npm run build-docs',
    'npm install',
  ])('refuses %j', command => expect(isCheck(command)).toBe(false))

  it('takes no longer for a command made of many flags', () => {
    const before = performance.now()
    isCheck(`node ${'--import --import a '.repeat(2_000)}x`)
    isCheck(`${'A="$B" '.repeat(2_000)}x`)
    expect(performance.now() - before).toBeLessThan(500)
  })
})

describe('detectCheckCommand', () => {
  let root: string
  beforeEach(() => (root = mkdtempSync(join(tmpdir(), 'turnweave-detect-'))))
  afterEach(() => rmSync(root, { recursive: true, force: true }))
  const scripts = (scripts: unknown) => writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts }))

  it('takes the type check and the tests of package.json, with its package manager', () => {
    expect(detectCheckCommand(root)).toBeUndefined()
    scripts({ typecheck: 'tsc', test: 'vitest run', build: 'x' })
    expect(detectCheckCommand(root)).toBe('npm run typecheck && npm test')
    writeFileSync(join(root, 'pnpm-lock.yaml'), '')
    expect(detectCheckCommand(root)).toBe('pnpm run typecheck && pnpm test')
    rmSync(join(root, 'pnpm-lock.yaml'))
    writeFileSync(join(root, 'bun.lock'), '')
    expect(detectCheckCommand(root)).toBe('bun run typecheck && bun run test')
  })

  it('finds nothing in the script of `npm init` or a broken file', () => {
    scripts({ test: 'echo "Error: no test specified" && exit 1' })
    expect(detectCheckCommand(root)).toBeUndefined()
    scripts([1])
    expect(detectCheckCommand(root)).toBeUndefined()
    writeFileSync(join(root, 'package.json'), '{')
    expect(detectCheckCommand(root)).toBeUndefined()
  })

  it('knows Cargo and Go, and what it finds counts as a check', () => {
    writeFileSync(join(root, 'go.mod'), '')
    expect(detectCheckCommand(root)).toBe('go test ./...')
    mkdirSync(join(root, 'src'))
    writeFileSync(join(root, 'Cargo.toml'), '')
    expect(detectCheckCommand(root)).toBe('cargo test')
    scripts({ typecheck: 'tsc', test: 'x' })
    for (const lock of ['', 'yarn.lock', 'bun.lock']) {
      if (lock) writeFileSync(join(root, lock), '')
      expect(isCheckCommand(detectCheckCommand(root)!, root)).toBe(true)
    }
  })
})
