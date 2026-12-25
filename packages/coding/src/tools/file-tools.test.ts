import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createHash } from 'crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { dispatchWithPermit as dispatchTool } from '../test-utils/tools.test-support.js'
import { ToolRegistry, type ToolContext, type ToolResult } from './registry.js'
import { fileTools } from './file-tools.js'
import { parseEditResultHash } from '../messages/tools.js'
import { PolicyEngine, type PolicyMode } from '../policy/engine.js'

let root: string
let outside: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'file-tools-ws-'))
  outside = mkdtempSync(join(tmpdir(), 'file-tools-out-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  rmSync(outside, { recursive: true, force: true })
})

function sha(text: string): string {
  return createHash('sha256').update(text, 'utf-8').digest('hex')
}

function write(rel: string, content: string): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true })
  writeFileSync(join(root, rel), content, 'utf-8')
}

function read(rel: string): string {
  return readFileSync(join(root, rel), 'utf-8')
}

function setup(mode: PolicyMode = 'normal', knownHashes?: Map<string, string>) {
  const registry = new ToolRegistry()
  for (const tool of fileTools) registry.register(tool)

  const context: ToolContext = {
    sessionId: 'session-1',
    agentId: 'main',
    policy: new PolicyEngine({ mode, workspaceRoot: root }),
    approve: async () => true,
    signal: new AbortController().signal,
    ...(knownHashes && { knownHashes }),
  }

  let seq = 0
  const run = (name: string, args: Record<string, unknown>): Promise<ToolResult> =>
    dispatchTool(registry, { id: `call-${++seq}`, name, arguments: args }, context)

  return { run }
}

function output(result: ToolResult): string {
  if (!result.ok) throw new Error(`expected success, got ${result.error.code}: ${result.error.message}`)
  return result.output
}

function errorCode(result: ToolResult): string | undefined {
  return result.ok ? undefined : result.error.code
}

describe('read_file', () => {
  it('returns only the requested line range together with the file hash', async () => {
    const content = Array.from({ length: 1000 }, (_, i) => `line ${i + 1}`).join('\n')
    write('big.ts', content)
    const { run } = setup()

    const out = output(await run('read_file', { path: 'big.ts', offset: 100, limit: 3 }))

    expect(out).toContain('line 100')
    expect(out).toContain('line 102')
    expect(out).not.toContain('line 103')
    expect(out).toContain(`sha256 ${sha(content)}`)
    expect(out).toContain('offset=103')
  })

  it('rejects an offset below 1 without reading the file', async () => {
    write('a.ts', 'x')
    const { run } = setup()

    expect(errorCode(await run('read_file', { path: 'a.ts', offset: 0 }))).toBe('invalid_input')
  })

  it('denies reads outside the workspace', async () => {
    const { run } = setup()

    expect(errorCode(await run('read_file', { path: join(outside, 'x.txt') }))).toBe('denied')
  })
})

describe('list_dir and glob_files', () => {
  it('lists files matching a glob inside the requested directory only', async () => {
    write('src/a.ts', '')
    write('src/b.md', '')
    write('lib/c.ts', '')
    const { run } = setup()

    const out = output(await run('glob_files', { pattern: '*.ts', path: 'src' }))

    expect(out).toContain('src/a.ts')
    expect(out).not.toContain('b.md')
    expect(out).not.toContain('lib/c.ts')
  })
})

describe('list_dir and glob_files with symlinks and ignore files', () => {
  it('does not follow symlinks out of the workspace when listing recursively', async () => {
    writeFileSync(join(outside, 'secret.ts'), '', 'utf-8')
    symlinkSync(outside, join(root, 'escape'))
    write('src/a.ts', '')
    const { run } = setup()

    const out = output(await run('list_dir', { path: '.', recursive: true }))

    expect(out).toContain('src/a.ts')
    expect(out).not.toContain('secret')
  })

  it('keeps files excluded by .gitignore even when the glob matches them', async () => {
    write('.gitignore', 'ignored.ts\n')
    write('ignored.ts', 'x')
    write('kept.ts', 'y')
    const { run } = setup()

    const out = output(await run('glob_files', { pattern: '**/*.ts' }))

    expect(out).toContain('kept.ts')
    expect(out).not.toContain('ignored.ts')
  })
})

describe('search_code', () => {
  it('explains literal no-match results and offers a different retrieval strategy', async () => {
    write('a.ts', 'rpc tool\nworkspaceRoot\n')
    const { run } = setup()
    const out = output(await run('search_code', { query: 'rpc.*tool|workspaceRoot' }))
    expect(out).toContain('No matches')
    expect(out).not.toContain('a.ts:')
    expect(out).toContain('literal')
    expect(out).toContain('semantic_search')
    expect(output(await run('search_code', { query: 'workspaceRoot' }))).toContain('a.ts:2:workspaceRoot')
  })

  it('skips ignored directories', async () => {
    write('node_modules/pkg/index.ts', 'const needle = 1')
    write('src/app.ts', 'const needle = 2')
    const { run } = setup()

    const out = output(await run('search_code', { query: 'needle' }))

    expect(out).toContain('src/app.ts')
    expect(out).not.toContain('node_modules')
  })

  it('caps the number of returned matches and says how many were hidden', async () => {
    write('many.ts', Array.from({ length: 80 }, () => 'match').join('\n'))
    const { run } = setup()

    const out = output(await run('search_code', { query: 'match' }))

    expect(out.split('\n').filter(line => line.startsWith('many.ts:')).length).toBe(50)
    expect(out).toContain('... and 30 more results')
  })

  it('treats the query as literal text, not a regular expression', async () => {
    write('a.ts', 'foo.*bar\nfooXbar')
    const { run } = setup()

    const out = output(await run('search_code', { query: 'foo.*bar' }))

    expect(out).toContain('a.ts:1:')
    expect(out).not.toContain('a.ts:2:')
  })
})

describe('write_file', () => {
  it('refuses to overwrite when the expected hash no longer matches', async () => {
    write('a.ts', 'v1')
    const staleHash = sha('v1')
    write('a.ts', 'changed outside the agent')
    const { run } = setup()

    const result = await run('write_file', { path: 'a.ts', content: 'mine', expected_sha256: staleHash })

    expect(errorCode(result)).toBe('conflict')
    expect(read('a.ts')).toBe('changed outside the agent')
  })

  it('refuses to overwrite an existing file without an expected hash', async () => {
    write('a.ts', 'original')
    const { run } = setup()

    const result = await run('write_file', { path: 'a.ts', content: 'blind overwrite' })

    expect(errorCode(result)).toBe('invalid_input')
    expect(read('a.ts')).toBe('original')
  })

  it('overwrites a file the agent wrote or read, without an expected hash, while it is unchanged', async () => {
    const { run } = setup('normal', new Map())

    output(await run('write_file', { path: 'plan.md', content: 'draft 1' }))
    output(await run('write_file', { path: 'plan.md', content: 'draft 2' }))
    expect(read('plan.md')).toBe('draft 2')

    write('seen.ts', 'v1')
    output(await run('read_file', { path: 'seen.ts', limit: 1 }))
    output(await run('write_file', { path: 'seen.ts', content: 'v2' }))
    expect(read('seen.ts')).toBe('v2')
  })

  it('still asks for a hash once the file changed after the agent last saw it', async () => {
    const { run } = setup('normal', new Map())
    output(await run('write_file', { path: 'plan.md', content: 'draft 1' }))
    write('plan.md', 'edited by the user')

    const result = await run('write_file', { path: 'plan.md', content: 'draft 2' })

    expect(errorCode(result)).toBe('invalid_input')
    expect(read('plan.md')).toBe('edited by the user')
  })

  it('creates new files and their parent directories', async () => {
    const { run } = setup()

    output(await run('write_file', { path: 'src/new/file.ts', content: 'export {}' }))

    expect(read('src/new/file.ts')).toBe('export {}')
  })

  it('refuses to overwrite protected files such as .env', async () => {
    write('.env', 'A=1')
    const { run } = setup()

    const result = await run('write_file', { path: '.env', content: 'B=2' })

    expect(errorCode(result)).toBe('denied')
    expect(read('.env')).toBe('A=1')
  })

  it('is denied in plan mode and creates nothing', async () => {
    const { run } = setup('plan')

    const result = await run('write_file', { path: 'a.ts', content: 'x' })

    expect(errorCode(result)).toBe('denied')
    expect(existsSync(join(root, 'a.ts'))).toBe(false)
  })

  it('refuses to write into a protected directory reached through an alias', async () => {
    mkdirSync(join(root, '.git'))
    writeFileSync(join(root, '.git', 'config'), 'original', 'utf-8')
    symlinkSync(join(root, '.git'), join(root, 'alias'))
    const { run } = setup()

    const result = await run('write_file', { path: 'alias/config', content: 'changed' })

    expect(errorCode(result)).toBe('denied')
    expect(read('.git/config')).toBe('original')
  })

  it('refuses a new subdirectory under a protected directory reached through an alias', async () => {
    mkdirSync(join(root, '.git'))
    symlinkSync(join(root, '.git'), join(root, 'alias'))
    const { run } = setup()

    const result = await run('write_file', { path: 'alias/hooks/new.sh', content: 'echo' })

    expect(errorCode(result)).toBe('denied')
    expect(existsSync(join(root, '.git', 'hooks'))).toBe(false)
  })

  it('keeps the existing file mode when overwriting', async () => {
    write('run.sh', 'old')
    chmodSync(join(root, 'run.sh'), 0o755)
    const { run } = setup()

    output(await run('write_file', { path: 'run.sh', content: 'new', expected_sha256: sha('old') }))

    expect(read('run.sh')).toBe('new')
    expect(statSync(join(root, 'run.sh')).mode & 0o777).toBe(0o755)
  })

  it('refuses to write through a symlink, even one that points inside the workspace', async () => {
    write('real.ts', 'original')
    symlinkSync(join(root, 'real.ts'), join(root, 'link.ts'))
    const { run } = setup()

    const result = await run('write_file', { path: 'link.ts', content: 'changed' })

    expect(errorCode(result)).toBe('denied')
    expect(read('real.ts')).toBe('original')
  })
})

describe('delete_file', () => {
  it('removes the file when the caller passes the current hash', async () => {
    write('old.ts', 'x')
    const { run } = setup()

    output(await run('delete_file', { path: 'old.ts', expected_sha256: sha('x') }))

    expect(existsSync(join(root, 'old.ts'))).toBe(false)
  })

  it('refuses to delete an existing file without an expected hash', async () => {
    write('old.ts', 'x')
    const { run } = setup()

    const result = await run('delete_file', { path: 'old.ts' })

    expect(errorCode(result)).toBe('invalid_input')
    expect(read('old.ts')).toBe('x')
  })
})

describe('str_replace', () => {
  it('rejects an old_str that occurs more than once', async () => {
    write('a.ts', 'x x')
    const { run } = setup()

    const result = await run('str_replace', { path: 'a.ts', old_str: 'x', new_str: 'y' })

    expect(errorCode(result)).toBe('execution_failed')
    expect(read('a.ts')).toBe('x x')
  })

  it('counts overlapping occurrences as multiple matches', async () => {
    write('a.ts', 'aaa')
    const { run } = setup()

    const result = await run('str_replace', { path: 'a.ts', old_str: 'aa', new_str: 'b' })

    expect(errorCode(result)).toBe('execution_failed')
    expect(read('a.ts')).toBe('aaa')
  })

  it('inserts the replacement text literally, without $-pattern expansion', async () => {
    write('a.ts', 'value')
    const { run } = setup()

    output(await run('str_replace', { path: 'a.ts', old_str: 'value', new_str: '$&-$1' }))

    expect(read('a.ts')).toBe('$&-$1')
  })
})

describe('apply_patch', () => {
  it('refuses to apply when the base hash is stale', async () => {
    write('a.ts', 'alpha beta')
    const staleHash = sha('alpha beta')
    write('a.ts', 'alpha beta gamma')
    const { run } = setup()

    const result = await run('apply_patch', {
      path: 'a.ts',
      base_sha256: staleHash,
      edits: [{ old_str: 'alpha', new_str: 'ALPHA' }],
    })

    expect(errorCode(result)).toBe('conflict')
    expect(read('a.ts')).toBe('alpha beta gamma')
  })

  it('applies every edit when the base hash matches', async () => {
    write('a.ts', 'alpha beta')
    const { run } = setup()

    output(await run('apply_patch', {
      path: 'a.ts',
      base_sha256: sha('alpha beta'),
      edits: [
        { old_str: 'alpha', new_str: 'ALPHA' },
        { old_str: 'beta', new_str: 'BETA' },
      ],
    }))

    expect(read('a.ts')).toBe('ALPHA BETA')
  })

  it('writes nothing when any single edit fails', async () => {
    write('a.ts', 'alpha beta')
    const { run } = setup()

    const result = await run('apply_patch', {
      path: 'a.ts',
      base_sha256: sha('alpha beta'),
      edits: [
        { old_str: 'alpha', new_str: 'ALPHA' },
        { old_str: 'missing', new_str: 'x' },
      ],
    })

    expect(result.ok).toBe(false)
    expect(read('a.ts')).toBe('alpha beta')
  })

  it('rejects an edit whose old_str is not unique at the time it applies', async () => {
    write('a.ts', 'dup')
    const { run } = setup()

    const result = await run('apply_patch', {
      path: 'a.ts',
      base_sha256: sha('dup'),
      edits: [
        { old_str: 'dup', new_str: 'dup dup' },
        { old_str: 'dup', new_str: 'x' },
      ],
    })

    expect(result.ok).toBe(false)
    expect(read('a.ts')).toBe('dup')
  })
})

describe('search regressions', () => {
  it('includes filenames when searching one explicit file', async () => {
    write('src/one.ts', 'const uniqueNeedle = 1')
    const { run } = setup()
    expect(output(await run('search_code', { query: 'uniqueNeedle', path: 'src/one.ts' }))).toContain('src/one.ts:1:const uniqueNeedle = 1')
  })

  it('includes hidden source files while preserving gitignore and configured ignores', async () => {
    write('.gitignore', '.hidden/ignored.ts\n')
    write('.hidden/kept.ts', 'needle')
    write('.hidden/ignored.ts', 'needle')
    write('.git/internal.ts', 'needle')
    const { run } = setup()
    const search = output(await run('search_code', { query: 'needle' }))
    const glob = output(await run('glob_files', { pattern: '**/*.ts' }))
    expect(search).toContain('.hidden/kept.ts:1:needle')
    expect(glob).toContain('.hidden/kept.ts')
    expect(search + glob).not.toContain('ignored.ts')
    expect(search + glob).not.toContain('internal.ts')
  })

  it('returns useful errors for an unavailable search path', async () => {
    const { run } = setup()
    const result = await run('search_code', { query: 'needle', path: 'missing' })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.message).toContain('missing')
  })
})

it('does not search unsupported explicit file types', async () => {
  write('unsupported.log', 'needle')
  const { run } = setup()
  expect(output(await run('search_code', { query: 'needle', path: 'unsupported.log' }))).toContain('No matches')
})

describe('edit results carry the new file hash', () => {
  it('lets the next edit chain from the returned hash without reading again', async () => {
    write('a.ts', 'one\ntwo\n')
    const { run } = setup()
    const first = output(await run('apply_patch', { path: 'a.ts', base_sha256: sha('one\ntwo\n'), edits: [{ old_str: 'one', new_str: 'uno' }] }))
    expect(parseEditResultHash(first)).toBe(sha('uno\ntwo\n'))
    const second = output(await run('str_replace', { path: 'a.ts', old_str: 'two', new_str: 'dos', expected_sha256: parseEditResultHash(first) }))
    expect(parseEditResultHash(second)).toBe(sha(read('a.ts')))
    const third = output(await run('write_file', { path: 'a.ts', content: 'tres', expected_sha256: parseEditResultHash(second) }))
    expect(parseEditResultHash(third)).toBe(sha('tres'))
  })
})

describe('edit results show the edited lines', () => {
  const file = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n') + '\n'

  it('str_replace shows the new lines with two lines of context, numbered like read_file', async () => {
    write('a.ts', file)
    const { run } = setup()
    const out = output(await run('str_replace', { path: 'a.ts', old_str: 'line 10\n', new_str: 'ten\nten and a half\n' }))
    expect(out.split('\n').slice(1)).toEqual(['8\tline 8', '9\tline 9', '10\tten', '11\tten and a half', '12\tline 11', '13\tline 12'])
  })

  it('apply_patch shows each edited region at its final line numbers', async () => {
    write('a.ts', file)
    const { run } = setup()
    const out = output(await run('apply_patch', { path: 'a.ts', base_sha256: sha(file), edits: [
      { old_str: 'line 3\n', new_str: 'three\n3b\n' },
      { old_str: 'line 25\n', new_str: '' },
    ] }))
    const shown = out.split('\n').slice(1)
    expect(shown).toContain('3\tthree')
    expect(shown).toContain('4\t3b')
    expect(shown).toContain('25\tline 24')
    expect(shown).toContain('26\tline 26')
    expect(shown).not.toContain('15\tline 14')
  })

  it('bounds a large edit instead of echoing the whole file', async () => {
    write('a.ts', file)
    const { run } = setup()
    const big = Array.from({ length: 200 }, (_, i) => `new ${i}`).join('\n') + '\n'
    const out = output(await run('str_replace', { path: 'a.ts', old_str: 'line 5\n', new_str: big }))
    expect(out.split('\n').length).toBeLessThan(50)
    expect(out).toContain('5\tnew 0')
  })

  it('write_file does not echo the content the model just wrote', async () => {
    const { run } = setup()
    expect(output(await run('write_file', { path: 'b.ts', content: file })).split('\n')).toHaveLength(1)
  })
})
