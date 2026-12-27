import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createGateway, type ModelEvent, type ModelRequest, type ToolResult } from '@turnweave/gateway'
import { codingTools, editingTools, type EditingToolsOptions, type FileChange } from '@turnweave/coding'
import { unifiedDiff } from '../../src/tools/diff.ts'

let base: string, root: string
const at = (path: string) => join(root, path)
const read = (path: string) => readFileSync(at(path), 'utf8')
const sha = (content: string | Buffer) => createHash('sha256').update(content).digest('hex')
function file(path: string, content: string | Buffer = '') {
  mkdirSync(dirname(at(path)), { recursive: true })
  writeFileSync(at(path), content)
  return sha(content)
}

/** A call the way the gateway makes it: authorize, then execute. */
async function use(name: string, input: Record<string, unknown>, options: Partial<EditingToolsOptions<undefined>> = {}) {
  const approve = vi.fn<(change: FileChange) => boolean>(() => true)
  const { tools, authorize } = editingTools<undefined>({ workspaceRoot: root, approve, ...options })
  const tool = tools.find(candidate => candidate.name === name)!
  const { signal } = new AbortController()
  const verdict = await authorize({ id: 'a', name, arguments: input }, tool, undefined, signal)
  const result = verdict === 'allow' ? ((await tool.execute(input, undefined, signal, { callId: 'c', operationKey: 'k' })) as ToolResult) : undefined
  return { verdict, result, approve, change: approve.mock.calls[0]?.[0], denied: typeof verdict === 'object' ? verdict.deny : undefined }
}
const edit = (path: string, old_text: string, new_text: string, expected_sha256: string, more = {}) =>
  use('edit_file', { path, old_text, new_text, expected_sha256, ...more })

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'turnweave-edit-')))
  root = join(base, 'repo')
  mkdirSync(root)
  writeFileSync(join(base, 'outside.txt'), 'outside')
})
afterEach(() => rmSync(base, { recursive: true, force: true }))

describe('edit_file', () => {
  it('shows the change, writes it, and tells the new state for the next one', async () => {
    const before = file('src/a.ts', 'one\ntwo\nthree\n')
    const { result, change } = await edit('src/a.ts', 'two', 'TWO\n2.5', before)
    expect(read('src/a.ts')).toBe('one\nTWO\n2.5\nthree\n')
    expect(change).toEqual({ path: 'src/a.ts', created: false, added: 2, removed: 1, diff: '@@ -1,3 +1,4 @@\n one\n-two\n+TWO\n+2.5\n three' })
    const now = sha('one\nTWO\n2.5\nthree\n')
    expect(result).toEqual({
      content: expect.stringMatching(new RegExp(`is now ${now.slice(0, 12)}$`)),
      data: { path: 'src/a.ts', created: false, added: 2, removed: 1, sha256: now },
    })
    expect((await edit('src/a.ts', 'one', 'ONE', now)).verdict).toBe('allow')
    expect(readdirSync(at('src'))).toEqual(['a.ts'])
  })

  it('takes the beginning of the hash, as the model has seen it, but not a wrong or a shorter one', async () => {
    const before = file('a', 'one\n')
    expect((await edit('a', 'one', '1', before.slice(0, 11))).denied).toMatch(/not as you last saw/)
    expect(read('a')).toBe('one\n')
    const wrong = before.slice(0, 11) + (before[11] === '0' ? '1' : '0')
    expect((await edit('a', 'one', '1', wrong)).denied).toMatch(/not as you last saw/)
    expect((await edit('a', 'one', '1', before.slice(0, 43) + '0'.repeat(21))).denied).toMatch(/not as you last saw/)
    expect((await edit('a', 'one', '1', before.slice(0, 12))).verdict).toBe('allow')
    expect(read('a')).toBe('1\n')
  })

  it('makes several replacements of a file in one call, each on the result of the one before', async () => {
    const before = file('a', 'one\ntwo\nthree\n')
    const edits = [
      { old_text: 'one', new_text: '1' },
      { old_text: '1\ntwo', new_text: '1\n2' },
      { old_text: 'e', new_text: 'E', replace_all: true },
    ]
    const { change, approve } = await use('edit_file', { path: 'a', expected_sha256: before, edits })
    expect(read('a')).toBe('1\n2\nthrEE\n')
    expect(approve).toHaveBeenCalledTimes(1)
    expect(change).toMatchObject({ added: 3, removed: 3 })
  })

  it('writes none of several replacements when one does not fit', async () => {
    const before = file('a', 'one two')
    const edits = [
      { old_text: 'one', new_text: '1' },
      { old_text: 'six', new_text: '6' },
    ]
    const { denied } = await use('edit_file', { path: 'a', expected_sha256: before, edits })
    expect(denied).toMatch(/Number 2 of the edits: old_text does not occur/)
    expect(read('a')).toBe('one two')
  })

  it.each([
    ['nothing', {}],
    ['only half', { old_text: 'one' }],
    ['both ways', { old_text: 'one', new_text: '1', edits: [{ old_text: 'one', new_text: '1' }] }],
  ])('says how to call it when it gets %s', async (_name, more) => {
    const before = file('a', 'one two')
    expect((await use('edit_file', { path: 'a', expected_sha256: before, ...more })).denied).toMatch(/either old_text and new_text, or edits/)
    expect(read('a')).toBe('one two')
  })

  it('takes both texts literally', async () => {
    const before = file('a', 'x $& (.*) y')
    await edit('a', '(.*)', "$& $1 $' \\n", before)
    expect(read('a')).toBe("x $& $& $1 $' \\n y")
  })

  it('needs to know which occurrence is meant', async () => {
    const before = file('a', 'x x')
    expect((await edit('a', 'x', 'y', before)).denied).toMatch(/2 times/)
    expect(read('a')).toBe('x x')
    await edit('a', 'x', 'y', before, { replace_all: true })
    expect(read('a')).toBe('y y')
  })

  it('keeps the line ends of the file', async () => {
    await edit('a', 'one\ntwo', '1\n2', file('a', 'one\r\ntwo\r\nthree\r\n'))
    expect(read('a')).toBe('1\r\n2\r\nthree\r\n')
    await edit('b', 'two', '2\n3', file('b', 'one\r\ntwo\nthree'))
    expect(read('b')).toBe('one\r\n2\n3\nthree')
  })

  it('keeps the mode, and a link stays a link', async () => {
    const before = file('run.sh', 'echo a')
    chmodSync(at('run.sh'), 0o775)
    symlinkSync('run.sh', at('link'))
    const { change } = await edit('link', 'a', 'b', before)
    expect(change?.path).toBe('run.sh')
    expect(read('run.sh')).toBe('echo b')
    expect(readdirSync(root).sort()).toEqual(['link', 'run.sh'])
    if (process.platform !== 'win32') expect(statSync(at('run.sh')).mode & 0o777).toBe(0o775)
  })

  it.each<[string, () => Parameters<typeof edit>, RegExp]>([
    [
      'a file that changed since it was read',
      () => {
        file('a', 'new')
        return ['a', 'new', 'x', sha('old')]
      },
      /not as you last saw it/,
    ],
    ['text that is not there', () => ['a', 'nope', 'x', file('a', 'abc')], /does not occur/],
    ['no change at all', () => ['a', 'abc', 'abc', file('a', 'abc')], /as it is/],
    ['a missing file', () => ['a', 'b', 'c', sha('')], /does not exist/],
    ['a binary file', () => ['a', 'b', 'c', file('a', Buffer.from([98, 0, 1]))], /binary/],
    ['text that is not UTF-8', () => ['a', 'b', 'c', file('a', Buffer.from([98, 0xe9, 98]))], /UTF-8/],
  ])('refuses %s without asking the user', async (_name, input, message) => {
    const { denied, approve } = await edit(...input())
    expect(denied).toMatch(message)
    expect(approve).not.toHaveBeenCalled()
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('refuses a write-protected file', async () => {
    const before = file('a', 'abc')
    chmodSync(at('a'), 0o444)
    expect((await edit('a', 'abc', 'x', before)).denied).toMatch(/write-protected/)
  })
})

describe('write_file', () => {
  it('creates a file with its directories', async () => {
    const { result, change } = await use('write_file', { path: 'new/deep/a.txt', content: 'x\ny\n' })
    expect(change).toEqual({ path: 'new/deep/a.txt', created: true, added: 2, removed: 0, diff: '@@ -0,0 +1,2 @@\n+x\n+y' })
    expect(read('new/deep/a.txt')).toBe('x\ny\n')
    expect(result?.data).toMatchObject({ created: true })
  })

  it('creates an empty file', async () => {
    const { change } = await use('write_file', { path: 'empty', content: '' })
    expect(change).toMatchObject({ diff: '', added: 0, removed: 0 })
    expect(read('empty')).toBe('')
  })

  it('replaces a file only for someone who knows its content', async () => {
    const before = file('a', 'old')
    expect((await use('write_file', { path: 'a', content: 'new' })).denied).toMatch(/already exists/)
    expect((await use('write_file', { path: 'a', content: 'new', expected_sha256: sha('?') })).denied).toMatch(/not as you last saw/)
    expect(read('a')).toBe('old')
    await use('write_file', { path: 'a', content: 'new', expected_sha256: before })
    expect(read('a')).toBe('new')
  })

  it('refuses a directory, a way through a file, and a state of a file that is not there', async () => {
    file('dir/a')
    expect((await use('write_file', { path: 'dir', content: '' })).denied).toMatch(/not a file/)
    expect((await use('write_file', { path: 'dir/a/b', content: '' })).denied).toMatch(/cannot be read/)
    expect((await use('write_file', { path: 'x', content: '', expected_sha256: sha('') })).denied).toMatch(/does not exist/)
    expect((await use('write_file', { path: '.', content: '' })).denied).toMatch(/not a file/)
  })
})

describe('the user', () => {
  it.each([false, undefined, 'yes', 1])('stops the change with anything but true: %s', async answer => {
    const { denied } = await use('write_file', { path: 'a', content: 'x' }, { approve: () => answer as boolean })
    expect(denied).toMatch(/did not approve/)
    expect(existsSync(at('a'))).toBe(false)
  })

  it('gets exactly what they approved: nothing is written when the file changes while they decide', async () => {
    const before = file('a', 'one two')
    const { result } = await use(
      'edit_file',
      { path: 'a', old_text: 'one', new_text: '1', expected_sha256: before },
      {
        approve: () => {
          file('a', 'one two three')
          return true
        },
      },
    )
    expect(result).toMatchObject({ isError: true, content: expect.stringMatching(/not as you last saw/) })
    expect(read('a')).toBe('one two three')

    const created = await use(
      'write_file',
      { path: 'b', content: 'mine' },
      {
        approve: () => {
          file('b', 'theirs')
          return true
        },
      },
    )
    expect(created.result?.isError).toBe(true)
    expect(read('b')).toBe('theirs')
    expect(readdirSync(root).sort()).toEqual(['a', 'b'])
  })

  it('is not asked about tools that read, and other tools that write need a rule of the host', async () => {
    const approve = vi.fn(() => true)
    const { authorize } = editingTools<undefined>({ workspaceRoot: root, approve })
    const { signal } = new AbortController()
    const tool = codingTools<undefined>({ workspaceRoot: root })[0]
    const call = { id: 'a', name: 'other', arguments: {} }
    expect(await authorize(call, tool, undefined, signal)).toBe('allow')
    expect(await authorize(call, { ...tool, effect: 'write' }, undefined, signal)).toHaveProperty('deny')
    expect(approve).not.toHaveBeenCalled()
  })
})

describe.each([
  ['edit_file', (path: string) => ({ path, old_text: 'outside', new_text: 'changed', expected_sha256: sha('outside') })],
  ['write_file', (path: string) => ({ path, content: 'changed' })],
  ['write_file', (path: string) => ({ path, content: 'changed', expected_sha256: sha('outside') })],
])('%s stays inside the workspace', (name, input) => {
  it.each<[string, () => string]>([
    ['a parent path', () => '../outside.txt'],
    ['an absolute path', () => join(base, 'outside.txt')],
    ['a new file outside', () => '../new.txt'],
    [
      'a link to a file outside',
      () => {
        symlinkSync(join(base, 'outside.txt'), at('link'))
        return 'link'
      },
    ],
    [
      'a way through a link to a directory outside',
      () => {
        symlinkSync(base, at('up'))
        return 'up/outside.txt'
      },
    ],
    [
      'a new file behind such a link',
      () => {
        symlinkSync(base, at('up'))
        return 'up/x/new.txt'
      },
    ],
    [
      'a link that leads nowhere yet',
      () => {
        symlinkSync(join(base, 'new.txt'), at('link'))
        return 'link'
      },
    ],
    [
      'a file with secrets',
      () => {
        file('.env', 'outside')
        return '.env'
      },
    ],
    ['a new file with secrets', () => 'config/.env.local'],
    ['a hook of git', () => '.git/hooks/pre-commit'],
    [
      '.git behind a link',
      () => {
        mkdirSync(at('.git'))
        symlinkSync(at('.git'), at('g'))
        return 'g/config2'
      },
    ],
  ])('against %s', async (_name, path) => {
    const { verdict, approve } = await use(name, input(path()))
    expect(verdict).toHaveProperty('deny')
    expect(approve).not.toHaveBeenCalled()
    expect(readFileSync(join(base, 'outside.txt'), 'utf8')).toBe('outside')
    expect(readdirSync(base).sort()).toEqual(['outside.txt', 'repo'])
  })
})

it('writes nothing once the turn is cancelled', async () => {
  const { tools } = editingTools({ workspaceRoot: root, approve: () => true })
  const stop = AbortSignal.abort()
  const before = file('a', 'one')
  await expect(tools[1].execute({ path: 'b', content: '' }, undefined, stop, { callId: 'c', operationKey: 'k' })).rejects.toThrow()
  await expect(
    tools[0].execute({ path: 'a', old_text: 'one', new_text: '1', expected_sha256: before }, undefined, stop, { callId: 'c', operationKey: 'k' }),
  ).rejects.toThrow()
  expect(readdirSync(root)).toEqual(['a'])
  expect(read('a')).toBe('one')
})

it('replacing a file leaves another hard link to it alone', async () => {
  const before = file('a', 'one')
  linkSync(at('a'), join(base, 'copy'))
  await edit('a', 'one', 'two', before)
  expect(readFileSync(join(base, 'copy'), 'utf8')).toBe('one')
})

it('the diff notes a missing line end, and is quick for files that share nothing', () => {
  expect(unifiedDiff('a', 'a\n').text).toContain('\\ No newline at end of file')
  const lines = (seed: number) => Array.from({ length: 30_000 }, (_, i) => `${(i * seed) % 99_991}`).join('\n')
  const started = Date.now()
  expect(unifiedDiff(lines(7), lines(13)).added).toBeGreaterThan(1000)
  expect(Date.now() - started).toBeLessThan(4000)
})

it('works in a gateway: read, change, answer', async () => {
  file('a.txt', 'color: red\n')
  const requests: ModelRequest[] = []
  const edits = editingTools<undefined>({ workspaceRoot: root, approve: () => true })
  const ai = createGateway({
    model: 'm',
    tools: [...codingTools<undefined>({ workspaceRoot: root }), ...edits.tools],
    authorize: edits.authorize,
    provider: {
      async *stream(request): AsyncGenerator<ModelEvent> {
        requests.push(structuredClone(request))
        const last = request.messages.at(-1)!
        const call = (name: string, input: object): ModelEvent => ({ type: 'tool-call-delta', id: name, name, argumentsDelta: JSON.stringify(input) })
        if (last.role === 'user') yield call('read_file', { path: 'a.txt' })
        else if (requests.length === 2)
          yield call('edit_file', { path: 'a.txt', old_text: 'red', new_text: 'blue', expected_sha256: /sha256 (\w{12})/.exec(last.content)![1] })
        else yield { type: 'text-delta', text: 'done' }
        yield { type: 'end' }
      },
    },
  })
  expect((await ai.run({ messages: [{ role: 'user', content: '?' }], context: undefined })).text).toBe('done')
  expect(read('a.txt')).toBe('color: blue\n')
})
