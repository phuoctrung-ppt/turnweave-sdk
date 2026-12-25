import { it, expect } from 'vitest'
import { codingAgent, mayRead, Checkpoints, sha256 } from '../src/index.js'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
it('protects the same files in batch reads as in individual reads', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tw-read-'))
  try {
    writeFileSync(join(root, 'blocked'), 'private')
    writeFileSync(join(root, 'a'), 'ok')
    const permissions = { deny: ['read_file:blocked', 'mcp'] }
    const agent = codingAgent({ workspaceRoot: root, parallelReads: true, extensionNames: ['mcp'], permissions })
    const batch = agent.tools.find((t) => t.name === 'read_files')!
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
    history
      .start('format')
      .wrote({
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
  const tool = agent.tools.find((t) => t.name === 'read_files')!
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
    const batch = codingAgent({ workspaceRoot: root, parallelReads: true }).tools.find((t) => t.name === 'read_files')!
    const result = String(await batch.execute({ paths: ['long', 'short'] }, undefined, new AbortController().signal, { callId: 'c', operationKey: 'k' }))
    const [, last, next] = /lines 1-(\d+) \/ 151[\s\S]*use offset=(\d+) to continue/.exec(result)!
    expect(Number(last)).toBeLessThan(150)
    expect(Number(next)).toBe(Number(last) + 1)
    expect(result).toContain('=== short (lines 1-1 / 1')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
