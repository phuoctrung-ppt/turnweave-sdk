import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createGateway, type GatewayEvent, type ProviderAdapter } from '@turnweave/gateway'
import { codingAgent, codingLoop, type CodingLoopOptions } from '@turnweave/coding'

// They start real programs, which takes a while on a busy machine.
vi.setConfig({ testTimeout: 20_000 })

let root: string
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'turnweave-loop-')))
  mkdirSync(join(root, 'src'))
  put('src/a.js', 'module.exports = 1\n')
  put('test.js', "process.exit(require('./src/a.js') === 2 ? 0 : 1)\n")
  put('package.json', '{"scripts":{"test":"node test.js"}}')
})
afterEach(() => rmSync(root, { recursive: true, force: true }))
const put = (path: string, content: string) => writeFileSync(join(root, path), content)

type Step = [name: string, input: object] | string
const run = (command: string): Step => ['run_command', { command }]
const read: Step = ['read_file', { path: 'src/a.js' }]
const set = (value: number): (() => Step) => edit('src/a.js', `module.exports = ${value}\n`)
const edit = (path: string, content: string) => (): Step => {
  const before = readFileSync(join(root, path))
  return ['write_file', { path, content, expected_sha256: createHash('sha256').update(before).digest('hex') }]
}

/** The model takes these steps, a text being an answer. It passes every answer and cites all evidence. */
async function work(steps: (Step | (() => Step))[], options: Partial<CodingLoopOptions<undefined>> = {}, kind = 'implementation') {
  const left = [...steps]
  let verifications = 0
  const provider: ProviderAdapter = {
    async *stream({ messages }) {
      const { content } = messages.at(-1)!
      let text = ''
      if (content.includes('[Preparation]')) {
        expect(content).toContain('- implementation:')
        text = JSON.stringify({ goal: 'g', taskKind: kind, criteria: [{ id: 'c1', text: 'c' }], steps: [{ id: 's1', text: 's' }] })
      } else if (content.includes('[Verification]')) {
        verifications++
        const { evidence, unmet } = JSON.parse(content.split('\n').find(line => line.startsWith('{"contract"'))!)
        const evidenceIds = evidence.map(({ id }: { id: string }) => id)
        text = JSON.stringify({ passed: !unmet.length, blocked: false, criterionIds: ['c1'], evidenceIds, issues: [] })
      } else if (content.includes('[Review]')) text = '{"passed":true,"issues":[]}'
      else {
        const next = left.shift()
        if (!next) throw new Error('The model was asked once too often')
        const step = typeof next === 'function' ? next() : next
        if (typeof step === 'string') text = step
        else yield { type: 'tool-call-delta', id: `call${left.length}`, name: step[0], argumentsDelta: JSON.stringify(step[1]) }
      }
      if (text) yield { type: 'text-delta', text }
      yield { type: 'end' }
    },
  }
  const ai = createGateway({
    model: 'm',
    provider,
    ...codingAgent({ workspaceRoot: root, mode: 'auto' }),
    loop: codingLoop({ workspaceRoot: root, mode: 'auto', ...options }),
  })
  const events: GatewayEvent[] = []
  for await (const event of ai.stream({ messages: [{ role: 'user', content: 'Do it' }], context: undefined })) events.push(event)
  expect(left).toEqual([])
  const done = events.at(-1) as Extract<GatewayEvent, { type: 'done' }>
  expect(done.type).toBe('done')
  return {
    done,
    verifications,
    /** Who asked for each command: the model, or the gateway with a check that was missing or had failed. */
    askedBy: done.messages.flatMap(message =>
      message.role === 'assistant'
        ? (message.toolCalls ?? []).filter(({ name }) => name === 'run_command').map(({ id }) => id.split(/[_\d]/)[0])
        : [],
    ),
    phases: events.flatMap(event => (event.type === 'phase' ? [event.phase] : [])),
    held: events.flatMap(event => (event.type === 'held-back' ? [event.issues] : [])),
    evidence: done.evidence!.map(({ kind, name, passed }) => (kind === 'check' ? `${name}: ${passed}` : kind)),
  }
}

describe.skipIf(process.platform === 'win32')('codingLoop', () => {
  it('runs the check that the model forgot, and shows the answer only once it passes', async () => {
    const { done, held, evidence, verifications } = await work([read, set(3), 'Fixed', set(2), 'Really fixed'])
    expect(held).toEqual([['The check failed: npm test']])
    expect(evidence).toEqual(['observation', 'change', 'change', 'npm test: true'])
    expect(done).toMatchObject({ text: 'Really fixed', outcome: 'verified' })
    expect(verifications).toBe(1)
  })

  it.each<[string, Partial<CodingLoopOptions<undefined>>, string[]]>([
    ['in auto mode', {}, ['call', 'recheck', 'recheck']],
    ['with a rule', { mode: 'ask', permissions: { allow: ['run_command:npm test'] } }, ['call', 'recheck', 'recheck']],
    // Then it only runs once more, for the answer.
    ['but not when somebody has to be asked', { mode: 'ask' }, ['call', 'check']],
    ['but not when it is turned off', { recheck: false }, ['call', 'check']],
    ['but not against a rule', { permissions: { deny: ['run_command:npm test'] } }, ['call', 'check']],
  ])('runs a failed check again right after a change %s', async (_name, options, askedBy) => {
    const done = await work([run('npm test'), set(3), set(2), 'Fixed'], options)
    expect(done).toMatchObject({ askedBy, evidence: ['change', 'change', 'npm test: true'], held: [] })
  })

  it('does not run a check again that rewrites files', async () => {
    put('src/a.js', 'module.exports = 1\n')
    const { askedBy } = await work([run('npm test -- --fix'), set(2), 'Fixed'])
    expect(askedBy).toEqual(['call', 'check'])
  })

  it('takes a check that the model ran, but not one with a pipe', async () => {
    expect((await work([set(2), run('npm test'), 'Done'])).evidence).toEqual(['change', 'npm test: true'])
    // Now it is run once more, without the pipe.
    put('src/a.js', 'module.exports = 1\n')
    expect((await work([set(2), run('npm test | tail -5'), 'Done'])).evidence).toEqual(['change', 'observation', 'npm test: true'])
  })

  it('tells a command that changes files from one that only looks', async () => {
    const looked = await work([run('cat src/a.js'), 'It is 1'], {}, 'analysis')
    expect(looked.evidence).toEqual(['observation'])
    const changed = await work([run('echo "module.exports = 2" > src/a.js'), 'Done'])
    expect(changed.evidence).toEqual(['change', 'npm test: true'])
  })

  it('does not take a commit or ignored files for a change', async () => {
    execFileSync('git', ['init', '-q'], { cwd: root })
    put('.gitignore', 'log\n')
    const commit = 'git add -A && git -c user.name=a -c user.email=a@b.c commit -qm x'
    const { evidence } = await work([run(commit), run('echo x > log && mkdir -p dist && echo x > dist/a.js'), 'Committed'])
    expect(evidence).toEqual(['observation', 'observation'])
  })

  it('needs no check for documentation, without one in the project, or when it is turned off', async () => {
    put('README.md', 'a')
    expect((await work([edit('README.md', 'b'), 'Done'])).evidence).toEqual(['change'])
    expect((await work([set(3), 'Done'], { check: false })).evidence).toEqual(['change'])
    put('package.json', '{}')
    expect((await work([set(2), 'Done'])).evidence).toEqual(['change'])
  })

  it('takes a command of the host as the check, also one it does not know', async () => {
    const { evidence } = await work([set(2), 'Done'], { check: () => 'node ./test.js' })
    expect(evidence).toEqual(['change', 'node ./test.js: true'])
  })

  it('counts no check that could not start', async () => {
    const answers = ['Done', 'Done', 'Done']
    await expect(work([set(2), ...answers], { check: 'missing-program' })).rejects.toMatchObject({ code: 'no_progress' })
  })

  it('reviews code only when asked to', async () => {
    expect((await work([set(2), 'Done'])).phases).not.toContain('reviewing')
    put('src/a.js', 'module.exports = 1\n')
    expect((await work([set(2), 'Done'], { review: true })).phases).toContain('reviewing')
  })

  it('refuses to count a failed edit as a change', async () => {
    const { evidence } = await work([['write_file', { path: 'src/a.js', content: 'x' }], read, 'It exists already'], {}, 'analysis')
    expect(evidence).toEqual(['observation'])
  })

  it('gives the same content the same version, whoever asks', async () => {
    const version = () => codingLoop({ workspaceRoot: root }).sourceVersion!(undefined, new AbortController().signal)
    const before = await version()
    put('src/a.js', 'module.exports = 1\n')
    expect(await version()).toBe(before)
    put('src/b.js', '')
    const added = await version()
    expect(added).not.toBe(before)
    rmSync(join(root, 'src/b.js'))
    expect(await version()).toBe(before)
  })
})
