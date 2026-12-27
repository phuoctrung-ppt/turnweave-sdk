import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ConfigError, createGateway, type ModelEvent, type ModelRequest, type ToolResult } from '@turnweave/gateway'
import { codingTools, type CodingToolsOptions } from '@turnweave/coding'

const meta = { callId: 'c', operationKey: 'k' }
let base: string, root: string

function file(path: string, content: string | Buffer = '') {
  const full = join(root, path)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, content)
}

async function use(
  name: string,
  input: Record<string, unknown>,
  options: Partial<CodingToolsOptions<unknown>> = {},
  signal = new AbortController().signal,
) {
  const tool = codingTools({ workspaceRoot: root, ...options }).find(candidate => candidate.name === name)!
  return (await tool.execute(input, undefined, signal, meta)) as ToolResult
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'turnweave-coding-')))
  root = join(base, 'repo')
  mkdirSync(root)
  writeFileSync(join(base, 'outside.txt'), 'TOPSECRET')
})
afterEach(() => rmSync(base, { recursive: true, force: true }))

const paths: Array<[string, (path: string) => Record<string, unknown>]> = [
  ['read_file', path => ({ path })],
  ['list_dir', path => ({ path })],
  ['search_code', path => ({ query: 'topsecret', path })],
  ['glob_files', path => ({ pattern: '*', path })],
]

describe.each(paths)('%s stays inside the workspace', (name, input) => {
  it.each([
    ['a parent path', () => '../outside.txt'],
    ['the parent directory', () => '..'],
    ['a parent path in disguise', () => 'src/../../outside.txt'],
    ['an absolute path', () => join(base, 'outside.txt')],
    [
      'a link to a file outside',
      () => {
        symlinkSync(join(base, 'outside.txt'), join(root, 'link'))
        return 'link'
      },
    ],
    [
      'a way through a link to a directory outside',
      () => {
        symlinkSync(base, join(root, 'up'))
        return 'up/outside.txt'
      },
    ],
    [
      'a sibling whose name starts like the workspace',
      () => {
        mkdirSync(join(base, 'repo-private'))
        writeFileSync(join(base, 'repo-private/a'), 'TOPSECRET')
        return '../repo-private/a'
      },
    ],
  ])('against %s', async (_name, path) => {
    file('src/a.ts')
    const { content, isError } = await use(name, input(path()))
    expect(isError).toBe(true)
    expect(content).toMatch(/outside the workspace/)
    expect(content).not.toContain('TOPSECRET')
  })

  it('and explains a path that does not exist', async () => {
    expect(await use(name, input('missing'))).toMatchObject({
      isError: true,
      content: expect.stringMatching(/missing.*does not exist|does not exist.*missing/),
    })
  })
})

describe('files that hold secrets', () => {
  const secret = ['.env', '.env.local', 'config/.ENV', 'server.pem', 'deep/tls.key', '.npmrc', '.git/config', '.ssh/id_ed25519', 'id_rsa']

  it.each(secret)('are not read, found or listed: %s', async path => {
    file(path, 'needle = TOPSECRET')
    file('a.txt', 'nothing')
    expect(await use('read_file', { path })).toMatchObject({ isError: true, content: expect.stringMatching(/protected/) })
    expect((await use('search_code', { query: 'needle' })).content).not.toContain('TOPSECRET')
    expect((await use('glob_files', { pattern: '**' })).content).toBe('a.txt')
    const name = path.split('/')[0]
    if (path === name) expect((await use('list_dir', { path: '.' })).content).toBe('a.txt\n(1 protected entry not shown)')
  })

  it('are not searched when named, nor reached through a link inside the workspace', async () => {
    file('.env', 'needle')
    symlinkSync(join(root, '.env'), join(root, 'settings.txt'))
    for (const path of ['.env', 'settings.txt']) {
      expect(await use('read_file', { path })).toMatchObject({ isError: true })
      expect(await use('search_code', { query: 'needle', path })).toMatchObject({ isError: true })
    }
  })

  it('are told apart from templates and look-alikes', async () => {
    for (const path of ['.env.example', 'src/keyboard.key.ts', '.gitignore', '.github/ci.yml', 'environment.ts']) {
      file(path, 'plain')
      expect((await use('read_file', { path })).isError, path).toBeUndefined()
    }
  })

  it('are open when the host says so', async () => {
    file('.env', 'needle=1')
    expect((await use('read_file', { path: '.env' }, { allowSecretFiles: true })).content).toContain('needle=1')
    expect((await use('search_code', { query: 'needle' }, { allowSecretFiles: true })).content).toContain('.env:1:needle=1')
  })
})

describe('read_file', () => {
  const lines = (count: number, width = 0) => Array.from({ length: count }, (_, index) => `line ${index + 1}${'.'.repeat(width)}`).join('\n')

  it('reads a usual source file in one call', async () => {
    file('long.ts', Array.from({ length: 260 }, (_, index) => `line ${index + 1}`).join('\n'))
    expect((await use('read_file', { path: 'long.ts' })).data).toMatchObject({ start: 1, end: 260, total: 260 })
  })

  it('returns the lines asked for, numbered, with the hash of the whole file', async () => {
    file('a.ts', lines(10))
    const sha256 = createHash('sha256').update(lines(10)).digest('hex')
    const { content, data } = await use('read_file', { path: 'a.ts', offset: 3, limit: 2 })
    expect(content).toBe(
      `=== a.ts (lines 3-4 / 10, sha256 ${sha256.slice(0, 12)}) ===\n3\tline 3\n4\tline 4\n... 6 more lines; use offset=5 to continue`,
    )
    expect(data).toEqual({ path: 'a.ts', start: 3, end: 4, total: 10, sha256 })
  })

  it('stops early enough for the note on how to go on to reach the model', async () => {
    file('a.ts', lines(400, 200))
    const { content, data } = await use('read_file', { path: 'a.ts', limit: 500 }, { maxOutputBytes: 5_000 })
    expect(Buffer.byteLength(content)).toBeLessThanOrEqual(5_000)
    expect(content).toMatch(new RegExp(`use offset=${(data as { end: number }).end + 1} to continue$`))
  })

  it('goes on past a line that is longer than everything it may return', async () => {
    file('a.js', Array(5).fill('đ'.repeat(9_000)).join('\n'))
    const { content, data } = await use('read_file', { path: 'a.js' }, { maxOutputBytes: 1_000 })
    expect(Buffer.byteLength(content)).toBeLessThanOrEqual(1_000)
    expect(content).toMatch(/characters cut/)
    expect((data as { end: number }).end).toBeGreaterThanOrEqual(1)
    expect(content).toMatch(/use offset=\d to continue$/)
  })

  it.each<[string, Record<string, unknown>, RegExp]>([
    ['a directory', { path: 'dir' }, /not a file/i],
    ['a binary file', { path: 'image.png' }, /binary/i],
    ['a start behind the end', { path: 'a.ts', offset: 9 }, /2 lines/],
  ])('explains why it cannot read %s', async (_name, input, message) => {
    file('dir/x')
    file('image.png', Buffer.from([137, 80, 0, 1]))
    file('a.ts', 'a\nb')
    expect(await use('read_file', input)).toMatchObject({ isError: true, content: expect.stringMatching(message) })
  })
})

describe('list_dir', () => {
  it('shows one level of any kind of file, directories first', async () => {
    file('main.go')
    file('b/x.py')
    file('a/y.rs')
    file('Makefile')
    symlinkSync(base, join(root, 'zlink'))
    expect((await use('list_dir', {})).content).toBe('a/\nb/\nMakefile\nmain.go\nzlink@')
  })
})

describe('search_code', () => {
  it('finds literal text in any language, without regard to case, with file and line', async () => {
    file('main.go', 'x\nfunc Run(a) {')
    file('b.py', 'run(a)')
    file('c.txt', 'runxay')
    expect((await use('search_code', { query: 'run(a)' })).content).toBe('b.py:1:run(a)\nmain.go:2:func Run(a) {')
  })

  it('looks only where it is told to, also in a single file', async () => {
    file('a/x.ts', 'hit')
    file('b/x.ts', 'hit')
    expect((await use('search_code', { query: 'hit', path: 'a' })).content).toBe('a/x.ts:1:hit')
    expect((await use('search_code', { query: 'hit', path: './b/x.ts' })).content).toBe('b/x.ts:1:hit')
  })

  it('leaves out what .gitignore names, node_modules and binary files, but not hidden files', async () => {
    file('.gitignore', 'out/')
    file('out/a.js', 'hit')
    file('node_modules/p/a.js', 'hit')
    file('bin.dat', Buffer.from('hit\0hit'))
    file('.github/ci.yml', 'hit')
    expect((await use('search_code', { query: 'hit' })).content).toBe('.github/ci.yml:1:hit')
  })

  it('does not follow links out of the workspace', async () => {
    symlinkSync(base, join(root, 'up'))
    file('a', 'x')
    expect((await use('search_code', { query: 'topsecret' })).content).toMatch(/^No matches/)
  })

  it('says how many matches it left out', async () => {
    file('a.txt', 'hit\n'.repeat(80))
    expect((await use('search_code', { query: 'hit' })).content).toMatch(/\n\.\.\. and 30 more matches/)
  })

  it('takes a query that looks like an option as text', async () => {
    file('a.txt', 'use --files here')
    expect((await use('search_code', { query: '--files' })).content).toBe('a.txt:1:use --files here')
  })

  it('stops when the turn is cancelled', async () => {
    file('a.txt', 'x')
    await expect(use('search_code', { query: 'x' }, {}, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
  })
})

describe('glob_files', () => {
  it('finds names at any depth, and paths from the workspace or the given directory', async () => {
    file('a.test.ts')
    file('src/ui/b.test.ts')
    file('src/ui/b.ts')
    expect((await use('glob_files', { pattern: '*.test.ts' })).content).toBe('a.test.ts\nsrc/ui/b.test.ts')
    expect((await use('glob_files', { pattern: 'src/**/*.ts' })).content).toBe('src/ui/b.test.ts\nsrc/ui/b.ts')
    expect((await use('glob_files', { pattern: 'ui/b.ts', path: 'src' })).content).toBe('src/ui/b.ts')
    expect((await use('glob_files', { pattern: '*.go' })).content).toMatch(/^No files match/)
  })

  it('fits a long list into the output', async () => {
    for (let index = 0; index < 60; index++) file(`some/rather/long/directory/name/file-${index}.txt`)
    const { content } = await use('glob_files', { pattern: '*.txt' }, { maxOutputBytes: 1_000 })
    expect(Buffer.byteLength(content)).toBeLessThanOrEqual(1_000)
    expect(content).toMatch(/and \d+ more files/)
  })
})

describe('codingTools', () => {
  it('refuses a workspace that is no directory, when it is called', () => {
    file('a')
    for (const workspaceRoot of [join(root, 'a'), join(root, 'missing')]) expect(() => codingTools({ workspaceRoot })).toThrow(ConfigError)
  })

  it('works in the workspace of whoever asks, beside other tools', async () => {
    for (const name of ['one', 'two']) {
      mkdirSync(join(base, name))
      writeFileSync(join(base, name, 'who.txt'), `I am ${name}`)
    }
    const requests: ModelRequest[] = []
    const provider = {
      async *stream(request: ModelRequest): AsyncIterable<ModelEvent> {
        requests.push(structuredClone(request))
        if (request.messages.at(-1)!.role === 'user')
          yield { type: 'tool-call-delta', id: 'a', name: 'read_file', argumentsDelta: '{"path":"who.txt"}' }
        else yield { type: 'text-delta', text: request.messages.at(-1)!.content }
        yield { type: 'end' }
      },
    }
    const other = { name: 'orders_find', description: '', effect: 'read' as const, inputSchema: { type: 'object' }, execute: vi.fn(async () => '') }
    const ai = createGateway<{ repo: string }>({
      model: 'm',
      provider,
      tools: [...codingTools<{ repo: string }>({ workspaceRoot: ({ repo }) => join(base, repo) }), other],
    })
    const answers = await Promise.all(['one', 'two'].map(repo => ai.run({ messages: [{ role: 'user', content: '?' }], context: { repo } })))
    expect(answers.map(({ text }) => text.split('\n')[1])).toEqual(['1\tI am one', '1\tI am two'])
    expect(requests[0].tools.map(({ name }) => name)).toEqual(['read_file', 'list_dir', 'search_code', 'glob_files', 'orders_find'])
  })

  it('tells the model nothing about where the workspace is when it is gone', async () => {
    const tool = codingTools({ workspaceRoot: () => join(base, 'gone') })[0]
    await expect(tool.execute({ path: 'a' }, undefined, new AbortController().signal, meta)).rejects.toThrow()
  })

  it.skipIf(process.getuid?.() === 0)('reports a file it has no right to read', async () => {
    file('locked.txt', 'x')
    chmodSync(join(root, 'locked.txt'), 0)
    const { content, isError } = await use('read_file', { path: 'locked.txt' })
    expect(isError).toBe(true)
    expect(content).toMatch(/cannot be read/)
    expect(content).not.toContain(base)
  })
})
