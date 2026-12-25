import { describe, it, expect } from 'vitest'
import { isEligibleCheckCommand, splitFilteredCheck } from './command-eligibility.js'

describe('isEligibleCheckCommand', () => {
  it.each(['pytest --collect-only', 'cargo test --no-run', 'jest --listTests', 'tsc --showConfig', 'npx vitest list', 'npm test -- --listTests', 'npm test$UNSET'])('rejects discovery or shell-expanded command %s', command => {
    expect(isEligibleCheckCommand(command)).toBe(false)
  })
  it('accepts npm test', () => expect(isEligibleCheckCommand('npm test')).toBe(true))
  it('accepts npm run build', () => expect(isEligibleCheckCommand('npm run build')).toBe(true))
  it('accepts vitest', () => expect(isEligibleCheckCommand('npx vitest')).toBe(true))
  it('accepts tsc', () => expect(isEligibleCheckCommand('tsc')).toBe(true))
  it('accepts pytest', () => expect(isEligibleCheckCommand('python -m pytest')).toBe(true))
  it('accepts cargo test', () => expect(isEligibleCheckCommand('cargo test')).toBe(true))
  it('accepts go test', () => expect(isEligibleCheckCommand('go test ./...')).toBe(true))
  it('accepts git diff --check', () => expect(isEligibleCheckCommand('git diff --check')).toBe(true))
  it('rejects compound &&', () => expect(isEligibleCheckCommand('npm test && echo ok')).toBe(false))
  // `&&` stops at the first failure, so a chain of checks fails exactly when one of them does.
  it.each(['npm run typecheck && npm test', 'npm run typecheck && npm test && npm run build', "npx vitest run 'src/a b.test.ts' && tsc --noEmit"])('accepts a chain of checks %s', command => {
    expect(isEligibleCheckCommand(command)).toBe(true)
  })
  it.each([
    'npm run typecheck && npm test 2>&1 | tail -12',
    'npm test && npm run build | tail -5',
    'npm test || npm run build',
    'npm test && rm -rf dist',
    'npm test &&',
    '&& npm test',
    'npm test & & npm run build',
    "npm test '&&' npm run build",
  ])('rejects a chain that is not all plain checks: %s', command => {
    expect(isEligibleCheckCommand(command)).toBe(false)
  })
  it('rejects pipeline', () => expect(isEligibleCheckCommand('npm test | tee out')).toBe(false))
  it('rejects semicolon', () => expect(isEligibleCheckCommand('npm test; rm -rf /')).toBe(false))
  it('rejects substitution', () => expect(isEligibleCheckCommand('npm test $(echo x)')).toBe(false))
  it('rejects backticks', () => expect(isEligibleCheckCommand('npm test `echo x`')).toBe(false))
  it('rejects redirection', () => expect(isEligibleCheckCommand('npm test > out.txt')).toBe(false))
  it('rejects background', () => expect(isEligibleCheckCommand('npm test &')).toBe(false))
  it('rejects help option', () => expect(isEligibleCheckCommand('npm test --help')).toBe(false))
  it('rejects version option', () => expect(isEligibleCheckCommand('tsc --version')).toBe(false))
  it('rejects dry-run', () => expect(isEligibleCheckCommand('npm test --dry-run')).toBe(false))
  it('rejects echo-only', () => expect(isEligibleCheckCommand('echo success')).toBe(false))
  it('rejects printf-only', () => expect(isEligibleCheckCommand('printf ok')).toBe(false))
  it('rejects arbitrary shell', () => expect(isEligibleCheckCommand('ls -la')).toBe(false))
})

it.each(["npm test '--dry-run'", 'tsc "--showConfig"', 'npx tsc --init', 'npm run test --if-present', 'jest --passWithNoTests', 'npm test -- --listTests=true'])('rejects skipped/discovery checks even with quoted options: %s', command => {
  expect(isEligibleCheckCommand(command)).toBe(false)
})

it.each(['make test -n', 'make build --just-print', 'make test --recon', 'make check -qn', 'pytest --co', 'python -m pytest --co', 'go test -n ./...', 'go build -n ./...', 'make test --question'])('rejects dry-run and collection aliases: %s', command => {
  expect(isEligibleCheckCommand(command)).toBe(false)
})

describe('splitFilteredCheck', () => {
  it.each([
    ['npm test', { check: 'npm test', lead: '', last: 'npm test', filter: '' }],
    ['npm test 2>&1 | tail -30', { check: 'npm test', lead: '', last: 'npm test 2>&1', filter: 'tail -30' }],
    ['npm test 2>&1 | grep -E "FAIL|Error" | head -40', { check: 'npm test', lead: '', last: 'npm test 2>&1', filter: 'grep -E "FAIL|Error" | head -40' }],
    ['npm run typecheck && npm test 2>&1 | tail -35', { check: 'npm run typecheck && npm test', lead: 'npm run typecheck && ', last: 'npm test 2>&1', filter: 'tail -35' }],
    ['npm run typecheck && npm test', { check: 'npm run typecheck && npm test', lead: 'npm run typecheck && ', last: 'npm test', filter: '' }],
    ["npm test | grep 'a;b$c`d\\e'", { check: 'npm test', lead: '', last: 'npm test', filter: "grep 'a;b$c`d\\e'" }],
    ['npm test | grep "a|b;c&d<e>f"', { check: 'npm test', lead: '', last: 'npm test', filter: 'grep "a|b;c&d<e>f"' }],
  ])('splits %s', (command, expected) => expect(splitFilteredCheck(command)).toEqual(expected))

  it.each([
    'ls | tail', 'npm test | tee out.txt', 'npm test | tail > f', 'npm test; ls | tail',
    'npm test | tail && npm run build', 'npm test || true', 'npm test | grep $(id)',
    // other redirections, or 2>&1 on a non-last check
    'npm test > out.txt | tail', 'npm test 2>/dev/null | tail', 'npm test 2>&1 && npm run build | tail',
    // quotes, newlines, empty stages
    "npm test | grep 'abc", 'npm test | grep "abc', 'npm "test | tail',
    'npm test\n| tail', 'npm test | tail\nls', 'npm test | tail -5\r', "npm test | grep 'a\nb'",
    'npm test |', 'npm test | ', 'npm test | | tail', 'npm test | tail |', '| tail',
    // expansion and escapes in double quotes or bare
    'npm test | grep "$HOME"', 'npm test | grep "`id`"', 'npm test | grep "a\\b"', 'npm test | grep a\\b',
    'npm test | tail -5 # x', 'npm test | grep (a)', 'npm test | rg --pre sh x', 'npm test | tailx',
    'npm test | tail -5 &', 'npm test | tail <in',
    // `#` outside quotes in the check part comments out the rebuilt script
    'npm test # x', 'npm test #x | tail', 'npm run test #x && npm test', 'npm run test # x && npm test | tail',
    // quoting must not hide an rg option that runs a program
    'npm test | rg "--pre" sh x', 'npm test | rg --p""re=sh x', "npm test | rg '--pre=sh' x",
    'npm test | rg --hostname-bin sh x', 'npm test | rg --hostname-bin=sh x', 'npm test | rg "--hostname"-bin sh x',
  ])('rejects %j', command => expect(splitFilteredCheck(command)).toBeUndefined())

  it('allows a quoted # in the check', () => {
    expect(splitFilteredCheck("npm test -- -t 'a#b'")?.check).toBe("npm test -- -t 'a#b'")
  })

  it('keeps piped commands ineligible as completion evidence', () => {
    expect(isEligibleCheckCommand('npm test 2>&1 | tail -30')).toBe(false)
  })
})
