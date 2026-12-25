import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { dispatchWithPermit as dispatchTool } from '../test-utils/tools.test-support.js'
import { ToolRegistry, type ToolContext, type ToolResult } from './registry.js'
import { shellTools, statusPreservingScript } from './shell.js'
import { PolicyEngine, type PolicyMode } from '../policy/engine.js'

let root: string
let outside: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'shell-ws-'))
  outside = mkdtempSync(join(tmpdir(), 'shell-out-'))
  mkdirSync(join(root, 'sub'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  rmSync(outside, { recursive: true, force: true })
})

function setup(options: { mode?: PolicyMode; approve?: ToolContext['approve'] } = {}) {
  const registry = new ToolRegistry()
  for (const tool of shellTools) registry.register(tool)

  const context: ToolContext = {
    sessionId: 'session-1',
    agentId: 'main',
    policy: new PolicyEngine({ mode: options.mode ?? 'normal', workspaceRoot: root }),
    approve: options.approve,
    signal: new AbortController().signal,
  }

  let seq = 0
  const run = (args: Record<string, unknown>, ctx: ToolContext = context): Promise<ToolResult> =>
    dispatchTool(registry, { id: `call-${++seq}`, name: 'run_command', arguments: args }, ctx)

  return { run, context }
}

function errorCode(result: ToolResult): string | undefined {
  return result.ok ? undefined : result.error.code
}

describe('run_command', () => {
  it('does not run a shell command until the user grants it', async () => {
    const { run } = setup()
    const marker = join(root, 'marker.txt')

    const result = await run({ command: `touch ${marker}` })

    expect(errorCode(result)).toBe('approval_required')
    expect(existsSync(marker)).toBe(false)
  })

  it('runs the command once approved and returns its output', async () => {
    const approve = vi.fn(async () => true)
    const { run } = setup({ approve })

    const result = await run({ command: 'echo hello' })

    expect(result).toMatchObject({ ok: true, output: 'hello\n' })
    expect(approve).toHaveBeenCalledTimes(1)
  })

  it('does not run arbitrary shell in plan mode', async () => {
    const approve = vi.fn(async () => true)
    const { run } = setup({ mode: 'plan', approve })
    const marker = join(root, 'marker.txt')

    const result = await run({ command: `touch ${marker}` })

    expect(errorCode(result)).toBe('denied')
    expect(existsSync(marker)).toBe(false)
    expect(approve).not.toHaveBeenCalled()
  })

  it('runs in the requested directory inside the workspace', async () => {
    const { run } = setup({ approve: async () => true })

    const result = await run({ command: 'pwd', cwd: 'sub' })

    expect(result).toMatchObject({ ok: true })
    if (result.ok) expect(result.output.trim()).toMatch(/\/sub$/)
  })

  it('denies a working directory outside the workspace', async () => {
    const { run } = setup({ approve: async () => true })

    const result = await run({ command: 'pwd', cwd: outside })

    expect(errorCode(result)).toBe('denied')
  })

  it('reports a non-zero exit as a failure with its stderr', async () => {
    const { run } = setup({ approve: async () => true })

    const result = await run({ command: 'echo boom 1>&2; exit 2' })

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.code).toBe('execution_failed')
      expect(result.error.message).toContain('exit code 2')
      expect(result.error.message).toContain('boom')
    }
  })

  it('reports timeout with its own code and never as success', async () => {
    const { run } = setup({ approve: async () => true })

    const result = await run({ command: 'sleep 30', timeout_ms: 150 })

    expect(errorCode(result)).toBe('timeout')
  })

  it('reports cancellation with its own code when the turn is aborted', async () => {
    const { run, context } = setup({ approve: async () => true })
    const controller = new AbortController()
    const pending = run({ command: 'sleep 30' }, { ...context, signal: controller.signal })

    setTimeout(() => controller.abort(), 100)
    const result = await pending

    expect(errorCode(result)).toBe('cancelled')
  })

  it('caps command output at 32KB, since every later request resends it', async () => {
    const { run } = setup({ approve: async () => true })
    const result = await run({ command: 'head -c 50000 /dev/zero | tr "\\0" a' })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.output).toContain('kept the start and the end of this stream, 32768 bytes in all')
      expect(result.output.length).toBeLessThan(33_000)
    }
  })

  it('applies the output limit from the context to stdout and stderr separately', async () => {
    const { run, context } = setup({ approve: async () => true })
    const result = await run({ command: 'head -c 20000 /dev/zero | tr "\\0" a; head -c 20000 /dev/zero | tr "\\0" b >&2' }, { ...context, maxOutputBytes: 1024 })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.output).toContain('kept the start and the end of this stream, 1024 bytes in all')
      expect(result.output.length).toBeLessThan(3_000)
      expect(result.output).toContain('[stderr]')
    }
  })

  it('marks truncated output so the cut is visible to the model', async () => {
    const { run } = setup({ approve: async () => true })

    const result = await run({ command: 'head -c 200000 /dev/zero | tr "\\0" a' })

    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.output).toContain('bytes omitted')
      expect(result.output).toContain('kept the start and the end')
      expect(result.output.length).toBeLessThan(200_000)
    }
  })

  it('blocks commands matched by the safety blocklist before spawning', async () => {
    const { run } = setup({ approve: async () => true })

    const result = await run({ command: 'shutdown now' })

    expect(errorCode(result)).toBe('denied')
  })

  it('rejects input that violates the schema without asking for approval', async () => {
    const approve = vi.fn(async () => true)
    const { run } = setup({ approve })

    const missing = await run({})
    const badTimeout = await run({ command: 'echo hi', timeout_ms: 'soon' })

    expect(errorCode(missing)).toBe('invalid_input')
    expect(errorCode(badTimeout)).toBe('invalid_input')
    expect(approve).not.toHaveBeenCalled()
  })

  it('rejects a blank command or an out-of-range timeout without running anything', async () => {
    const { run } = setup({ approve: async () => true })

    const blank = await run({ command: '   ' })
    const tooLong = await run({ command: 'echo hi', timeout_ms: 10_000_000 })

    expect(errorCode(blank)).toBe('invalid_input')
    expect(errorCode(tooLong)).toBe('invalid_input')
  })
})

describe('run_command behind an output filter', () => {
  const approve = async () => true
  let scratch: string
  let savedTmp: string | undefined

  // A private TMPDIR keeps other test files' scratch directories out of the leak check.
  beforeEach(() => {
    savedTmp = process.env.TMPDIR
    scratch = mkdtempSync(join(tmpdir(), 'shell-tmp-'))
    process.env.TMPDIR = scratch
  })

  afterEach(() => {
    if (savedTmp === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = savedTmp
    rmSync(scratch, { recursive: true, force: true })
  })

  function checkWorkspace(code: number, typecheckCode = 0) {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ scripts: { test: 'node t.js', typecheck: `node -e "process.exit(${typecheckCode})"` } }),
    )
    writeFileSync(join(root, 't.js'), "for (let i = 1; i <= 50; i++) console.log('line ' + i)\nprocess.exit(Number(require('fs').readFileSync('code.txt', 'utf8')))\n")
    writeFileSync(join(root, 'code.txt'), String(code))
  }

  function shellTmpDirs(): string[] {
    return readdirSync(scratch).filter(name => name.startsWith('keelson-check-'))
  }

  it('fails when the check fails behind tail and keeps the filtered output', async () => {
    checkWorkspace(1)
    const { run } = setup({ approve })

    const result = await run({ command: 'npm test 2>&1 | tail -3' })

    expect(result.ok).toBe(false)
    expect(JSON.stringify(result)).toContain('line 50')
    expect(JSON.stringify(result)).not.toContain('line 10')
  })

  it('succeeds when the check passes behind tail', async () => {
    checkWorkspace(0)
    const { run } = setup({ approve })
    expect((await run({ command: 'npm test 2>&1 | tail -3' })).ok).toBe(true)
  })

  it('fails when the check fails behind a grep with no match', async () => {
    checkWorkspace(1)
    const { run } = setup({ approve })
    expect((await run({ command: 'npm test 2>&1 | grep nothing-matches' })).ok).toBe(false)
  })

  it('succeeds when a passing check is filtered down to nothing', async () => {
    checkWorkspace(0)
    const { run } = setup({ approve })
    expect((await run({ command: 'npm test 2>&1 | grep nothing-matches' })).ok).toBe(true)
  })

  it('succeeds when head closes the pipe on a passing check', async () => {
    checkWorkspace(0)
    const { run } = setup({ approve })
    expect((await run({ command: 'npm test 2>&1 | head -1' })).ok).toBe(true)
  })

  describe('when the filter closes the pipe early', () => {
    // Small outputs never trigger EPIPE: the check must write far more than a pipe buffer.
    function bigCheck(code: number, signal = false) {
      writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node big.js' } }))
      writeFileSync(join(root, 'big.js'), `const line = 'x'.repeat(99) + '\\n'\nfor (let i = 0; i < 3000; i++) process.stdout.write(line)\n` +
        (signal ? "process.kill(process.pid, 'SIGKILL')\n" : `process.exitCode = ${code}\n`))
    }
    it.each(['npm test 2>&1 | head -3', 'npm test 2>&1 | grep -m1 x', 'npm test 2>&1 | grep -q x', 'npm test 2>&1 | grep x | head -3'])('passes a passing check behind %s', async command => {
      bigCheck(0)
      const { run } = setup({ approve })
      expect((await run({ command })).ok).toBe(true)
    })
    it('fails a failing check behind head', async () => {
      bigCheck(1)
      const { run } = setup({ approve })
      expect((await run({ command: 'npm test 2>&1 | head -3' })).ok).toBe(false)
    })
    it('fails a check killed by a signal behind head', async () => {
      bigCheck(0, true)
      const { run } = setup({ approve })
      expect((await run({ command: 'npm test 2>&1 | head -3' })).ok).toBe(false)
    })
  })

  it('leaves commands that are not checks as they are', async () => {
    const { run } = setup({ approve })
    expect((await run({ command: 'ls | grep nothing-matches' })).ok).toBe(false)
  })

  it('fails when the lead of a chain fails, and the check never runs', async () => {
    checkWorkspace(0, 1)
    const { run } = setup({ approve })

    const result = await run({ command: 'npm run typecheck && npm test 2>&1 | tail -3' })

    expect(result.ok).toBe(false)
    expect(JSON.stringify(result)).not.toContain('line 50')
  })

  it('removes its temporary directory and does not expose the rewritten script', async () => {
    checkWorkspace(1)
    const { run } = setup({ approve })
    const before = shellTmpDirs()

    const failed = await run({ command: 'npm test 2>&1 | tail -3' })
    const filtered = await run({ command: 'npm test 2>&1 | grep nothing-matches' })

    expect(shellTmpDirs()).toEqual(before)
    expect(JSON.stringify(failed)).not.toContain('keelson-check-')
    expect(JSON.stringify(failed)).not.toContain('echo $?')
    expect(filtered.ok).toBe(false)
  })

  it('quotes a status file path that contains a single quote', () => {
    const script = statusPreservingScript('npm test 2>&1 | tail -3', "/tmp/it's/status")
    expect(script).toContain(`'/tmp/it'\\''s/status'`)
    expect(statusPreservingScript('npm test', '/tmp/x')).toBeUndefined()
  })

  it('removes its temporary directory when the command times out', async () => {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'sleep 5' } }))
    const { run } = setup({ approve })
    const before = shellTmpDirs()

    const result = await run({ command: 'npm test 2>&1 | tail -3', timeout_ms: 300 })

    expect(errorCode(result)).toBe('timeout')
    expect(shellTmpDirs()).toEqual(before)
  })
})

describe('run_command exit reporting', () => {
  it('reports an exit only when the process exited', async () => {
    const { run, context } = setup({ approve: async () => true })
    let exits = 0
    const ctx = { ...context, onExited: () => { exits++ } }
    await run({ command: 'exit 3' }, ctx)
    expect(exits).toBe(1)
    await run({ command: 'sleep 5', timeout_ms: 100 }, ctx)
    expect(exits).toBe(1)
    rmSync(root, { recursive: true, force: true })
    const spawn = await run({ command: 'echo hi' }, ctx)
    expect(spawn.ok).toBe(false)
    expect(exits).toBe(1)
  })
})
