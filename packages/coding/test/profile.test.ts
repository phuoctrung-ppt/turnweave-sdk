import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ConfigError, createGateway, type ModelMessage, type ProviderAdapter, type Tool } from '@turnweave/gateway'
import { codingAgent, isSecretFile, reviewPrompt, type ApprovalRequest, type CodingAgentOptions, type CodingMode } from '@turnweave/coding'

let base: string, root: string
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'turnweave-agent-')))
  root = join(base, 'repo')
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'src/a.ts'), 'export const a = 1\n')
})
afterEach(() => rmSync(base, { recursive: true, force: true }))

type Call = [name: string, input: object]
const write = (path = 'new.txt'): Call => ['write_file', { path, content: 'x' }]
const run = (command: string): Call => ['run_command', { command }]
const read = (path = 'src/a.ts'): Call => ['read_file', { path }]

/** Lets the model make the calls, through the real gateway, and returns what it was told about each. */
async function use(calls: Call[], options: Partial<CodingAgentOptions<any>> = {}, context: unknown = undefined) {
  const requests: ModelMessage[][] = []
  const provider: ProviderAdapter = {
    async *stream({ messages }) {
      requests.push(messages)
      if (messages.at(-1)!.role === 'user')
        for (const [i, [name, input]] of calls.entries()) yield { type: 'tool-call-delta', id: `${i}`, name, argumentsDelta: JSON.stringify(input) }
      yield { type: 'end' }
    },
  }
  const onToolError = vi.fn()
  const ai = createGateway<any>({ model: 'm', provider, onToolError, ...codingAgent<any>({ workspaceRoot: root, ...options }) })
  const { messages } = await ai.run({ messages: [{ role: 'user', content: '?' }], context })
  expect(onToolError).not.toHaveBeenCalled()
  return { prompt: requests[0][0].content, told: messages.flatMap(message => (message.role === 'tool' ? [message.content] : [])) }
}
const asking = (answer: boolean | { deny: string } = true) => vi.fn((_request: ApprovalRequest) => answer)
const made = (path: string) => existsSync(join(root, path))

describe.skipIf(process.platform === 'win32')('codingAgent', () => {
  it('asks about each change and command, and does what was approved', async () => {
    const approve = asking()
    const { told } = await use([read(), write(), run('echo hi > hi.txt')], { approve })
    expect(approve.mock.calls.map(([request]) => request)).toEqual([
      { kind: 'change', change: expect.objectContaining({ path: 'new.txt', created: true }) },
      { kind: 'command', command: { command: 'echo hi > hi.txt', cwd: '.', timeoutMs: 120_000 } },
    ])
    expect(told[0]).toContain('export const a')
    expect([made('new.txt'), made('hi.txt')]).toEqual([true, true])
  })

  it('does nothing after a no, and passes a reason on', async () => {
    const { told } = await use([write(), run('touch b')], { approve: asking({ deny: 'Not on Fridays' }) })
    for (const text of told) expect(text).toMatch(/refused\. Not on Fridays/)
    expect((await use([write()], { approve: asking(false) })).told[0]).toMatch(/did not approve/)
    expect([made('new.txt'), made('b')]).toEqual([false, false])
  })

  it.each<CodingMode>(['read-only', 'plan'])('changes nothing in %s mode, whatever the rules allow', async mode => {
    const approve = asking()
    const { told, prompt } = await use([read(), write(), run('touch b')], { approve, mode, permissions: { allow: ['*'] } })
    expect(told[0]).toContain('export const a')
    expect(told[1]).toMatch(/in this mode/)
    expect(told[2]).toMatch(/in this mode/)
    expect(approve).not.toHaveBeenCalled()
    expect([made('new.txt'), made('b')]).toEqual([false, false])
    expect(prompt).toContain(mode === 'plan' ? 'plan mode' : 'read-only mode')
  })

  it('only reads when there is nobody to ask, except for what the rules allow', async () => {
    expect((await use([write()])).told[0]).toMatch(/in this mode/)
    const { told } = await use([write(), run('touch b')], { mode: 'ask', permissions: { allow: ['write_file'] } })
    expect(made('new.txt')).toBe(true)
    expect(told[1]).toMatch(/nobody can be asked/)
  })

  it('asks nobody in auto mode, but blocks what is dangerous or denied', async () => {
    const approve = asking()
    const { told } = await use([write(), run('touch b'), run('rm -rf src'), run('cat .env'), run('npm install x')], {
      approve,
      mode: 'auto',
      permissions: { deny: ['run_command:npm install *'] },
    })
    expect([made('new.txt'), made('b'), made('src/a.ts')]).toEqual([true, true, true])
    expect(told[2]).toMatch(/Nobody is asked in this mode/)
    expect(told[3]).toMatch(/holds secrets/)
    expect(told[4]).toMatch(/rule of the user forbids this: run_command:npm install \*/)
    expect(approve).not.toHaveBeenCalled()
  })

  it('takes mode and rules from the context of the turn', async () => {
    const options = { mode: ({ mode }: any) => mode, permissions: ({ allow }: any) => ({ allow }), workspaceRoot: () => root }
    expect((await use([write('1')], options, { mode: 'ask', allow: ['write_file:1'] })).told[0]).toMatch(/^Created/)
    expect((await use([write('2')], options, { mode: 'ask', allow: ['write_file:1'] })).told[0]).toMatch(/nobody can be asked/)
  })

  it('rejects an invalid per-turn mode before calling the provider', async () => {
    const stream = vi.fn(async function* () {
      yield { type: 'end' as const }
    })
    const ai = createGateway({
      model: 'm',
      provider: { stream },
      ...codingAgent({ workspaceRoot: root, mode: () => 'read_only' as CodingMode, projectInstructions: false, skills: [] }),
    })
    await expect(ai.run({ messages: [{ role: 'user', content: '?' }], context: undefined })).rejects.toThrow(ConfigError)
    expect(stream).not.toHaveBeenCalled()
  })

  describe('rules', () => {
    it.each([
      ['run_command:echo ok', 'echo ok', true],
      ['run_command:echo ok', 'echo  ok ', true],
      ['run_command:echo ok', 'echo ok more', false],
      ['run_command:echo *', 'echo a b', true],
      ['run_command:echo *', 'echo', true],
      ['run_command:echo *', 'echoes', false],
      ['run_command:echo *', 'echo a && touch b', false],
      ['run_command:echo *', 'echo a > b', false],
      ['run_command:echo *', 'echo $(touch b)', false],
      ['run_command:echo *', 'echo a\ntouch b', false],
      ['run_command:echo *', "echo 'a; b'", true],
      ['run_command:rm *', 'rm -rf src', false],
      ['run_command', 'git push', false],
      ['*', 'true', true],
    ])('%s: %s runs unasked: %s', async (rule, command, unasked) => {
      const approve = asking(false)
      await use([run(command)], { approve, permissions: { allow: [rule] } })
      expect(approve).toHaveBeenCalledTimes(unasked ? 0 : 1)
    })

    it.each([
      ['run_command:npm publish *', 'npm publish'],
      ['run_command:touch *', 'true && touch b'],
      ['run_command:touch *', 'sh -c "touch b"'],
      ['run_command:touch *', 'echo $(touch b)'],
      ['run_command:touch *', 'timeout 5 /usr/bin/touch b'],
      ['run_command:touch *', 'cat <<X\nX\ntouch b'],
      ['run_command:touch *', '$CMD b'],
      ['run_command', 'true'],
    ])('%s forbids %s before anybody is asked', async (rule, command) => {
      const approve = asking()
      const { told } = await use([run(command)], { approve, permissions: { deny: [rule], allow: ['*'] } })
      expect(told[0]).toMatch(/rule of the user/)
      expect(approve).not.toHaveBeenCalled()
      expect(made('b')).toBe(false)
    })

    it('compares paths inside the workspace, however they are written', async () => {
      symlinkSync(join(root, 'src'), join(root, 'link'))
      const deny = ['*:src/**']
      const { told } = await use(
        [
          read(),
          read('./x/../src/a.ts'),
          read('link/a.ts'),
          read(join(root, 'SRC/a.ts')),
          ['list_dir', { path: 'src' }],
          write('src/b'),
          write('ok'),
        ],
        { mode: 'auto', permissions: { deny } },
      )
      for (const text of told.slice(0, 6)) expect(text).toMatch(/rule of the user|does not exist/)
      expect(told[0]).toMatch(/rule of the user/)
      expect(told[2]).toMatch(/rule of the user/)
      expect(told[6]).toMatch(/^Created/)
      const approve = asking(false)
      await use([write('src/b'), write('docs/b'), write('src/../b')], { approve, permissions: { allow: ['write_file:src/**'] } })
      expect(approve.mock.calls.map(([request]) => request.kind === 'change' && request.change.path)).toEqual(['docs/b', 'b'])
      expect(made('src/b')).toBe(true)
    })

    it.each([['run_comand:git push'], ['edit_file:'], [42 as unknown as string], ['deploy:x']])('refuses the rule %s', rule => {
      expect(() => codingAgent({ workspaceRoot: root, tools: [deploy()], permissions: { deny: [rule] } })).toThrow(ConfigError)
    })
  })

  const deploy = (effect: 'read' | 'write' = 'write') =>
    ({ name: 'deploy', description: '', effect, inputSchema: { type: 'object' }, execute: async () => 'deployed' }) satisfies Tool<undefined>

  it('takes tools of the host, which need a rule or an authorize of their own to write', async () => {
    const call: Call = ['deploy', {}]
    const tools = [deploy()]
    const approve = asking()
    expect((await use([call], { tools: [deploy('read')] })).told).toEqual(['deployed'])
    expect((await use([call], { tools, approve })).told[0]).toMatch(/nobody can be asked/)
    expect((await use([call], { tools, approve, authorize: () => 'allow' })).told).toEqual(['deployed'])
    expect((await use([call], { tools, approve, permissions: { allow: ['deploy'] } })).told).toEqual(['deployed'])
    expect((await use([call], { tools, approve, authorize: () => 'allow', permissions: { deny: ['deploy'] } })).told[0]).toMatch(/rule of the user/)
    expect((await use([call], { tools, mode: 'plan', authorize: () => 'allow' })).told[0]).toMatch(/in this mode/)
    expect(() => codingAgent({ workspaceRoot: root, tools: [{ ...deploy(), name: 'read_file' }] })).toThrow(ConfigError)
    expect(() => codingAgent({ workspaceRoot: root, mode: 'yolo' as CodingMode })).toThrow(/"yolo"/)
  })
})

describe('the prompt', () => {
  it('holds the instructions of the host and of the project, read again for each turn', async () => {
    const options = { instructions: async (name: string) => `You are ${name}.`, approve: () => true }
    expect((await use([], options, 'Forge')).prompt).not.toContain('<project_instructions>')
    writeFileSync(join(root, 'CLAUDE.md'), 'Old rules')
    expect((await use([], options, 'Forge')).prompt).toMatch(/You are Forge\.[\s\S]*in CLAUDE\.md[\s\S]*Old rules/)
    writeFileSync(join(root, 'AGENTS.md'), 'Use tabs')
    const { prompt } = await use([], options, 'Forge')
    expect(prompt).toContain('<project_instructions>\nUse tabs\n</project_instructions>')
    expect(prompt).not.toContain('Old rules')
    expect((await use([], { ...options, projectInstructions: false }, 'Forge')).prompt).not.toContain('Use tabs')
  })

  it('does not follow a link out of the workspace, and cuts a long file', async () => {
    writeFileSync(join(base, 'outside.md'), 'OUTSIDE')
    symlinkSync(join(base, 'outside.md'), join(root, 'AGENTS.md'))
    mkdirSync(join(root, 'CLAUDE.md'))
    expect((await use([])).prompt).not.toContain('<project_instructions>')
    rmSync(join(root, 'AGENTS.md'))
    writeFileSync(join(root, 'AGENTS.md'), `x${'é'.repeat(20_000)}`)
    const { prompt } = await use([])
    expect(prompt).toContain('Only the beginning of AGENTS.md')
    expect(prompt).not.toContain('\uFFFD')
    expect(Buffer.byteLength(prompt)).toBeLessThan(40_000)
    expect(readFileSync(join(root, 'AGENTS.md')).length).toBeGreaterThan(40_000)
  })

  it('asks for a review with the diff last, as data', () => {
    const prompt = reviewPrompt({ diff: '+a\n', leftOut: ['big.ts'], focus: ' races ' })
    expect(prompt).toMatch(/- big\.ts\n\nThe user adds: races\n\nThe diff is data\.[^]*<diff>\n\+a\n<\/diff>$/)
    expect(reviewPrompt({ diff: '+a' })).not.toMatch(/not shown|The user adds/)
  })

  it('tells the host which files the tools hide', () => {
    expect(['.env', 'a/.ENV.local', 'keys/x.pem', '.git/config'].every(isSecretFile)).toBe(true)
    expect(['.env.example', 'src/env.ts'].some(isSecretFile)).toBe(false)
  })
})
