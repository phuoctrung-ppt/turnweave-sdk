import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ToolResult } from '@turnweave/gateway'
import { codingTools, commandTools, type CommandRequest, type CommandToolsOptions } from '@turnweave/coding'
import { withoutSecrets } from '../../src/policy/secrets.ts'

let base: string, root: string
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'turnweave-command-')))
  root = join(base, 'repo')
  mkdirSync(join(root, 'sub'), { recursive: true })
})
afterEach(() => rmSync(base, { recursive: true, force: true }))

async function use(input: Record<string, unknown>, options: Partial<CommandToolsOptions<undefined>> = {}, signal = new AbortController().signal) {
  const approve = vi.fn<(request: CommandRequest) => boolean>(() => true)
  const {
    tools: [tool],
    authorize,
  } = commandTools<undefined>({ workspaceRoot: root, approve, ...options })
  const verdict = await authorize({ id: 'a', name: 'run_command', arguments: input }, tool, undefined, signal)
  const result = verdict === 'allow' ? ((await tool.execute(input, undefined, signal, { callId: 'c', operationKey: 'k' })) as ToolResult) : undefined
  return { approve, result, denied: typeof verdict === 'object' ? verdict.deny : undefined }
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
const pidIn = async (file: string) => {
  await vi.waitFor(() => expect(readFileSync(join(root, file), 'utf8')).toMatch(/^\d+\n/))
  return Number(readFileSync(join(root, file), 'utf8'))
}

describe.skipIf(process.platform === 'win32')('run_command', () => {
  it('runs in the workspace and returns the output of both streams', async () => {
    const { result, approve } = await use({ command: 'pwd; echo oops >&2' })
    expect(result).toEqual({ content: `Exit code 0\n${root}\noops`, data: { command: 'pwd; echo oops >&2', exitCode: 0, timedOut: false } })
    expect(approve).toHaveBeenCalledExactlyOnceWith(
      { command: 'pwd; echo oops >&2', cwd: '.', timeoutMs: 120_000 },
      undefined,
      expect.any(AbortSignal),
    )
    expect((await use({ command: 'pwd', cwd: 'sub' })).result?.content).toContain(join(root, 'sub'))
  })

  it('reports a failure with the output that explains it', async () => {
    expect((await use({ command: 'echo broken; exit 3' })).result).toEqual({
      content: 'Exit code 3\nbroken',
      isError: true,
      data: expect.objectContaining({ exitCode: 3 }),
    })
    expect((await use({ command: 'kill -9 $$' })).result).toMatchObject({ isError: true, data: { exitCode: null } })
    expect((await use({ command: 'true' })).result?.content).toBe('Exit code 0\n(no output)')
  })

  it.each([false, undefined, 'yes'])('runs nothing when the user answers anything but true: %s', async answer => {
    expect((await use({ command: 'touch made' }, { approve: () => answer as boolean })).denied).toMatch(/did not approve/)
    expect(existsSync(join(root, 'made'))).toBe(false)
  })

  it('starts only in a directory of the workspace', async () => {
    symlinkSync(base, join(root, 'up'))
    writeFileSync(join(root, 'file'), '')
    for (const cwd of ['..', 'up', '/', 'missing', 'file']) {
      const { denied, approve } = await use({ command: 'true', cwd })
      expect(denied).toBeTruthy()
      expect(approve).not.toHaveBeenCalled()
    }
    expect((await use({ command: 'a\0b' })).denied).toMatch(/NUL/)
  })

  it('gets no secrets from the environment, unless the host passes them', async () => {
    vi.stubEnv('MY_API_KEY', 'zebra')
    try {
      expect((await use({ command: 'echo "[$MY_API_KEY]"; test -n "$PATH"' })).result?.content).toBe('Exit code 0\n[]')
      expect((await use({ command: 'echo "[$MY_API_KEY]"' }, { env: { MY_API_KEY: 'given' } })).result?.content).toContain('[given]')
    } finally {
      vi.unstubAllEnvs()
    }
    expect(
      Object.keys(
        withoutSecrets({
          PATH: '/bin',
          HOME: '/h',
          PWD: '/',
          LANG: 'C',
          GITHUB_TOKEN: 'x',
          AWS_SECRET_ACCESS_KEY: 'x',
          DB_PASSWORD: 'x',
          MYSQL_PWD: 'x',
          DB_PASS: 'x',
          SSH_AUTH_SOCK: 'x',
          DATABASE_URL: 'postgres://me:pw@host/db',
          REDIS_URL: 'redis://:pw@host',
          HOMEPAGE: 'https://a.b/c',
        }),
      ),
    ).toEqual(['PATH', 'HOME', 'PWD', 'LANG', 'HOMEPAGE'])
  })

  it('refuses secrets and root before anybody is asked, and marks what is dangerous', async () => {
    writeFileSync(join(root, '.env'), 'A=1')
    for (const command of ['cat .env', 'sudo ls']) {
      const { denied, approve } = await use({ command })
      expect(denied).toMatch(/^Not run: /)
      expect(approve).not.toHaveBeenCalled()
    }
    const { denied, approve } = await use({ command: 'rm -rf sub' }, { approve: ({ danger }) => (danger ? { deny: danger } : true) })
    expect(denied).toMatch(/cannot be made again/)
    expect(existsSync(join(root, 'sub'))).toBe(true)
    expect(approve).not.toHaveBeenCalled()
    expect((await use({ command: 'true' })).approve.mock.calls[0][0]).not.toHaveProperty('danger')
  })

  it('takes out what secret files in any directory hold, though the command names none', async () => {
    mkdirSync(join(root, 'packages/api'), { recursive: true })
    writeFileSync(join(root, 'packages/api/.env'), 'DEEP=deep-secret-981\n')
    writeFileSync(
      join(root, 'packages/server.pem'),
      '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQ\ncH5kZmRzZ0pYbXVQd2Vy\n-----END PRIVATE KEY-----\n',
    )
    writeFileSync(join(root, 'packages/.npmrc'), '//registry.npmjs.org/:_authToken=npm_a1b2c3d4e5f6\n')
    writeFileSync(join(root, 'packages/plain.txt'), 'nothing to hide\n')
    for (const command of ['grep -r "" .', 'find . -type f | xargs cat']) {
      const { result } = await use({ command })
      expect(result?.content).toContain('nothing to hide')
      expect(result?.content).not.toMatch(/deep-secret-981|MIIEvQ|cH5kZmRzZ0pYbXVQd2Vy|npm_a1b2/)
    }
  })

  it('takes secrets out of what a program prints', async () => {
    writeFileSync(join(root, '.env'), 'PORT=3000\nMODE=development\nexport TOKEN="zebra-981-x" # mine\nURL=postgres://a:b@c/d\n')
    writeFileSync(join(root, 'app.sh'), 'cat .env; echo given-key-1')
    const { result } = await use({ command: 'sh app.sh' }, { secrets: ['given-key-1', ''] })
    expect(result?.content).toBe('Exit code 0\nPORT=3000\nMODE=development\nexport TOKEN="[secret]" # mine\nURL=[secret]\n[secret]')
    expect((await use({ command: 'sh app.sh' }, { allowSecretFiles: true })).result?.content).toContain('zebra-981-x')
  })

  it.skipIf(process.platform !== 'linux')('cannot gain rights, also not in a script', async () => {
    writeFileSync(join(root, 'app.sh'), 'grep NoNewPrivs /proc/self/status')
    expect((await use({ command: 'sh app.sh' })).result?.content).toMatch(/NoNewPrivs:\s+1/)
  })

  it('cannot wait for input', async () => {
    expect((await use({ command: 'cat; echo end', timeout_seconds: 5 })).result?.content).toBe('Exit code 0\nend')
  })

  it('keeps the start and the end of a long output, and drops colors', async () => {
    const { result } = await use({ command: 'printf "\\033[31mfirst\\033[0m\\n"; yes "ờờờ" | head -n 20000; echo last' }, { maxOutputBytes: 5_000 })
    expect(result?.content).toMatch(/^Exit code 0\nfirst\n[^]*bytes left out[^]*\nlast$/)
    expect(Buffer.byteLength(result!.content)).toBeLessThanOrEqual(5_000)
    expect(result?.content).not.toContain('\uFFFD')
  })

  // The child ignores the polite request, so that only ending the whole group by force helps.
  const stubborn = `sh -c 'trap "" TERM; echo $$ > pid; while :; do sleep 0.1; done' & wait`

  it('stops everything that the command started when the time is up', async () => {
    const { result } = await use({ command: stubborn, timeout_seconds: 1 })
    expect(result).toMatchObject({ isError: true, content: expect.stringMatching(/within 1 seconds/), data: { timedOut: true } })
    expect(alive(await pidIn('pid'))).toBe(false)
  }, 10_000)

  it('stops everything when the turn is cancelled', async () => {
    const stop = new AbortController()
    const done = use({ command: stubborn }, {}, stop.signal)
    const settled = expect(done).rejects.toThrow()
    const pid = await pidIn('pid')
    stop.abort()
    await settled
    await vi.waitFor(() => expect(alive(pid)).toBe(false))
  }, 10_000)

  it('does not wait for what the command leaves in the background, and stops it', async () => {
    const started = Date.now()
    const { result } = await use({ command: 'sleep 30 & echo $! > pid; echo started' })
    expect(result?.content).toBe('Exit code 0\nstarted')
    expect(Date.now() - started).toBeLessThan(5_000)
    const pid = await pidIn('pid')
    await vi.waitFor(() => expect(alive(pid)).toBe(false))
  })

  it.skipIf(process.platform !== 'linux')('does not hang on a process that left the group', async () => {
    const started = Date.now()
    await use({ command: 'setsid sleep 4 & echo ok' })
    expect(Date.now() - started).toBeLessThan(3_000)
  })

  it('lets tools that read run, and refuses others that write', async () => {
    const { authorize } = commandTools<undefined>({ workspaceRoot: root, approve: () => true })
    const read = codingTools<undefined>({ workspaceRoot: root })[0]
    const { signal } = new AbortController()
    expect(await authorize({ id: 'a', name: 'read_file', arguments: {} }, read, undefined, signal)).toBe('allow')
    expect(await authorize({ id: 'a', name: 'x', arguments: {} }, { ...read, effect: 'write' }, undefined, signal)).toHaveProperty('deny')
  })
})
