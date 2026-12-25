import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { captureShell, codingAgent, mayRead, Checkpoints, sha256 } from '../src/index.ts'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
it('protects the same files in batch reads as in individual reads', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tw-read-'))
  try {
    writeFileSync(join(root, 'blocked'), 'private')
    writeFileSync(join(root, 'a'), 'ok')
    const permissions = { deny: ['read_file:blocked', 'mcp'] }
    const agent = codingAgent({ workspaceRoot: root, parallelReads: true, extensionNames: ['mcp'], permissions })
    const batch = agent.tools.find(t => t.name === 'read_files')!
    const result = await batch.execute({ paths: ['a', 'blocked'] }, undefined, new AbortController().signal, { callId: 'c', operationKey: 'k' })
    expect(result).toContain('Access denied')
    expect(result).toContain('ok')
    expect(result).not.toContain('private')
    expect(await mayRead(permissions, root, ['mcp'])('blocked')).toBe(false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
it('refuses to overwrite an edit after the checkpoint', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tw-undo-'))
  try {
    const full = join(root, 'file')
    const history = new Checkpoints()
    history.start('new').wrote({ full, path: 'file', after: sha256(Buffer.from('agent')) })
    writeFileSync(full, 'manual')
    await expect(history.undo(history.list()[0].id)).rejects.toThrow()
    expect(readFileSync(full, 'utf8')).toBe('manual')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
it('requires explicit confirmation of each shell path', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tw-shell-'))
  try {
    const full = join(root, 'file')
    writeFileSync(full, 'after')
    const history = new Checkpoints()
    history.start('format').wrote({
      source: 'shell',
      path: 'file',
      full,
      before: Buffer.from('before'),
      after: sha256(Buffer.from('after')),
    })
    const id = history.list()[0].id
    await expect(history.undo(id)).rejects.toThrow(/confirm/)
    expect(readFileSync(full, 'utf8')).toBe('after')
    await history.undo(id, ['file'])
    expect(readFileSync(full, 'utf8')).toBe('before')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
it('checks named read_files rules against the actual files', async () => {
  const agent = codingAgent({
    workspaceRoot: process.cwd(),
    parallelReads: true,
    permissions: { deny: ['read_files:private/**'] },
  })
  const tool = agent.tools.find(t => t.name === 'read_files')!
  const verdict = await agent.authorize(
    { id: 'r', name: 'read_files', arguments: { paths: ['private/a', 'package.json'] } },
    tool,
    undefined,
    new AbortController().signal,
  )
  expect(verdict).toHaveProperty('deny')
})
it('says in a batch where a long file was cut, so that nobody takes the part for the whole', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tw-long-'))
  try {
    writeFileSync(join(root, 'long'), ('x'.repeat(80) + '\n').repeat(150))
    writeFileSync(join(root, 'short'), 'end')
    const batch = codingAgent({ workspaceRoot: root, parallelReads: true }).tools.find(t => t.name === 'read_files')!
    const result = String(
      await batch.execute({ paths: ['long', 'short'] }, undefined, new AbortController().signal, { callId: 'c', operationKey: 'k' }),
    )
    const [, last, next] = /lines 1-(\d+) \/ 151[\s\S]*use offset=(\d+) to continue/.exec(result)!
    expect(Number(last)).toBeLessThan(150)
    expect(Number(next)).toBe(Number(last) + 1)
    expect(result).toContain('=== short (lines 1-1 / 1')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

describe('a shell command that deletes files', () => {
  let base: string, root: string, history: Checkpoints
  const at = (path: string) => join(root, path)
  const put = (path: string, content: string) => {
    mkdirSync(join(at(path), '..'), { recursive: true })
    writeFileSync(at(path), content)
  }
  beforeEach(async () => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'tw-deleted-')))
    root = join(base, 'project')
    mkdirSync(root)
    execFileSync('git', ['init', '-q'], { cwd: root })
    put('.gitignore', 'out\n')
    put('src/deep/tracked.ts', 'committed')
    execFileSync('git', ['add', '.'], { cwd: root })
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x'], { cwd: root })
    put('src/deep/tracked.ts', 'not committed')
    put('src/new.sh', 'never added')
    chmodSync(at('src/new.sh'), 0o755)
    history = await Checkpoints.open(root, join(base, 'history'))
  })
  afterEach(() => rmSync(base, { recursive: true, force: true }))

  /** Runs it as `run_command` would. */
  async function shell(command: string, title = command) {
    const { wrote } = history.start(title)
    const finish = await captureShell(root, async path => path !== 'secret', new AbortController().signal)
    execFileSync('sh', ['-c', command], { cwd: root })
    await finish(wrote)
  }
  const undoLast = (reviewed = history) => {
    const [{ id }] = reviewed.list()
    return reviewed.undo(
      id,
      reviewed.preview(id).map(({ path }) => path),
    )
  }

  it('gets back what was not in Git, with its directory and permissions, also after a restart', async () => {
    await shell('rm -rf src')
    const reopened = await Checkpoints.open(root, join(base, 'history'))
    const [{ id }] = reopened.list()
    expect(reopened.preview(id)).toEqual([
      { path: 'src/new.sh', source: 'shell', deleted: true },
      { path: 'src/deep/tracked.ts', source: 'shell', deleted: true },
    ])
    await expect(reopened.undo(id)).rejects.toThrow(/confirm/)
    expect(existsSync(at('src'))).toBe(false)
    await undoLast(reopened)
    expect(readFileSync(at('src/deep/tracked.ts'), 'utf8')).toBe('not committed')
    expect(readFileSync(at('src/new.sh'), 'utf8')).toBe('never added')
    expect(statSync(at('src/new.sh')).mode & 0o777).toBe(0o755)
    expect(reopened.list()).toEqual([])
  })

  it('leaves alone what the user has put in its place since', async () => {
    await shell('rm src/new.sh')
    writeFileSync(at('src/new.sh'), 'mine')
    await expect(undoLast()).rejects.toThrow(/Nothing was undone.*new\.sh/)
    expect(readFileSync(at('src/new.sh'), 'utf8')).toBe('mine')
  })

  it('does not follow a link that stands where the directory was', async () => {
    await shell('rm -rf src')
    mkdirSync(join(base, 'elsewhere'))
    for (const target of ['elsewhere', 'nowhere']) {
      symlinkSync(join(base, target), at('src'))
      await expect(undoLast()).rejects.toThrow(/Nothing was undone/)
      rmSync(at('src'))
    }
    expect(existsSync(join(base, 'elsewhere/new.sh'))).toBe(false)
    expect(existsSync(join(base, 'nowhere'))).toBe(false)
  })

  it('is undone together with what came before and after it', async () => {
    await shell('echo 2 > src/new.sh')
    const [{ id }] = history.list()
    await shell('rm src/new.sh')
    await shell('echo ignored > src/new.sh; echo 3 > .gitignore')
    // The new file is not known to the history, so it counts as one of the user.
    await expect(history.undo(id, ['src/new.sh', '.gitignore'])).rejects.toThrow(/new\.sh/)
    rmSync(at('src/new.sh'))
    await history.undo(id, ['src/new.sh', '.gitignore'])
    expect(readFileSync(at('src/new.sh'), 'utf8')).toBe('never added')
    expect(readFileSync(at('.gitignore'), 'utf8')).toBe('out\n')
  })

  it('does not keep ignored files, or those that may not be read', async () => {
    put('out', 'made again')
    put('secret', 'x')
    await shell('rm out secret')
    expect(history.list()).toEqual([])
  })
})
