import { describe, it, expect, afterAll, afterEach } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { ProcessManager, filterEnv } from './process-manager.js'

const workdir = mkdtempSync(join(tmpdir(), 'process-manager-'))
const manager = new ProcessManager()

afterEach(() => {
  manager.killAll()
})

afterAll(() => {
  rmSync(workdir, { recursive: true, force: true })
})

function request(command: string, overrides: Partial<Parameters<ProcessManager['run']>[0]> = {}) {
  return {
    command,
    cwd: workdir,
    timeoutMs: 10_000,
    signal: new AbortController().signal,
    ...overrides,
  }
}

async function waitUntilGone(pid: number, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0)
    } catch {
      return true
    }
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  return false
}

describe('ProcessManager.run', () => {
  it('does not block the event loop while a command runs', async () => {
    let ticks = 0
    const timer = setInterval(() => ticks++, 20)

    const outcome = await manager.run(request('sleep 0.4'))
    clearInterval(timer)

    expect(outcome.status).toBe('exited')
    expect(ticks).toBeGreaterThan(3)
  })

  it('captures stdout and stderr separately with the exit code', async () => {
    const outcome = await manager.run(request('echo out; echo err 1>&2; exit 3'))

    expect(outcome).toMatchObject({ status: 'exited', exitCode: 3, stdout: 'out\n', stderr: 'err\n' })
  })

  it('streams chunks to onOutput as they arrive', async () => {
    const chunks: Array<{ stream: string; text: string }> = []

    await manager.run(request('echo hello; echo oops 1>&2', {
      onOutput: (chunk) => chunks.push(chunk),
    }))

    expect(chunks).toContainEqual({ stream: 'stdout', text: 'hello\n' })
    expect(chunks).toContainEqual({ stream: 'stderr', text: 'oops\n' })
  })

  it('kills the whole process group when cancelled', async () => {
    const controller = new AbortController()
    const pidFile = join(workdir, 'grandchild.pid')
    const pending = manager.run(request(`sleep 30 & echo $! > ${pidFile}; wait`, { signal: controller.signal }))

    await waitForFile(pidFile)
    const grandchild = Number(readFileSync(pidFile, 'utf-8'))
    controller.abort()
    const outcome = await pending

    expect(outcome.status).toBe('cancelled')
    expect(await waitUntilGone(grandchild)).toBe(true)
    expect(manager.activeCount).toBe(0)
  })

  it('reports timeout as its own status, not as success', async () => {
    const outcome = await manager.run(request('sleep 30', { timeoutMs: 150 }))

    expect(outcome.status).toBe('timeout')
    expect(manager.activeCount).toBe(0)
  })

  it('cuts output over the cap from the middle, keeping its start and its end', async () => {
    // Test runners print their summary last; a cut that drops the end hides it.
    const outcome = await manager.run(request('printf START; head -c 300000 /dev/zero | tr "\\0" a; printf SUMMARY', { maxOutputBytes: 1000 }))

    expect(outcome.status).toBe('exited')
    if (outcome.status !== 'exited') return
    expect(outcome.stdout.startsWith('START')).toBe(true)
    expect(outcome.stdout.endsWith('SUMMARY')).toBe(true)
    expect(outcome.stdout).toContain('[... 299012 bytes omitted ...]')
    expect(Buffer.byteLength(outcome.stdout.replace(/\n\[\.\.\. \d+ bytes omitted \.\.\.\]\n/, ''))).toBe(1000)
    expect(outcome.stdoutOmitted).toBe(299_012)
    expect(outcome.stderrOmitted).toBe(0)
  })

  it('keeps the whole output when it fits the cap', async () => {
    const outcome = await manager.run(request('printf abc', { maxOutputBytes: 3 }))
    expect(outcome).toMatchObject({ status: 'exited', stdout: 'abc', stdoutOmitted: 0 })
  })

  it('does not split a multi-byte character at the start of the kept end', async () => {
    const outcome = await manager.run(request('head -c 3000 /dev/zero | tr "\\0" a; i=0; while [ $i -lt 400 ]; do printf "é"; i=$((i+1)); done', { maxOutputBytes: 1001 }))
    if (outcome.status !== 'exited') throw new Error(outcome.status)
    expect(outcome.stdout).not.toContain('\uFFFD')
    expect(outcome.stdout.endsWith('é')).toBe(true)
  })

  it('kills background children that outlive the shell so none are left orphaned', async () => {
    const pidFile = join(workdir, 'orphan.pid')
    const outcome = await manager.run(request(`sleep 30 & echo $! > ${pidFile}`))

    expect(outcome.status).toBe('exited')
    const orphan = Number(readFileSync(pidFile, 'utf-8'))
    expect(await waitUntilGone(orphan)).toBe(true)
  })

  it('reports a spawn failure when the working directory does not exist', async () => {
    const outcome = await manager.run(request('echo hi', { cwd: join(workdir, 'missing') }))

    expect(outcome.status).toBe('spawn_failed')
  })

  it('returns cancelled without spawning when the signal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort()

    const outcome = await manager.run(request('echo should-not-run', { signal: controller.signal }))

    expect(outcome.status).toBe('cancelled')
    expect(manager.activeCount).toBe(0)
  })

  it('does not pass credential-like variables to the child process', async () => {
    process.env.FAKE_TEST_API_KEY = 'sk-test-secret'
    try {
      const outcome = await manager.run(request('echo "key=$FAKE_TEST_API_KEY path=${PATH:+set}"'))

      expect(outcome).toMatchObject({ status: 'exited', stdout: 'key= path=set\n' })
    } finally {
      delete process.env.FAKE_TEST_API_KEY
    }
  })
})

describe('filterEnv', () => {
  it('keeps ordinary variables and drops credential-like names', () => {
    const filtered = filterEnv({
      PATH: '/usr/bin',
      HOME: '/home/u',
      SSH_AUTH_SOCK: '/tmp/agent.sock',
      OPENAI_API_KEY: 'sk-1',
      GITHUB_TOKEN: 'ghp_1',
      DB_PASSWORD: 'pw',
      MY_SECRET: 's',
      TOKENIZER_PATH: '/models',
      UNSET: undefined,
    })

    expect(filtered).toEqual({
      PATH: '/usr/bin',
      HOME: '/home/u',
      SSH_AUTH_SOCK: '/tmp/agent.sock',
      TOKENIZER_PATH: '/models',
    })
  })
})

async function waitForFile(path: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(path) && readFileSync(path, 'utf-8').trim() !== '') return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error(`file không xuất hiện: ${path}`)
}
