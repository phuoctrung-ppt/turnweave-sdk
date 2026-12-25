import { describe, it, expect } from 'vitest'
import { createHash } from 'crypto'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { ContextEngine } from './engine.js'
import { FILE_EDIT_MESSAGES, FILE_READ_MESSAGES } from '../messages/tools.js'

describe('ContextEngine', () => {
  it('records reads and marks stale', () => {
    const root = mkdtempSync(join(tmpdir(), 'ctx-'))
    try {
      const engine = new ContextEngine(root)
      engine.recordRead('src/a.ts', 'hash1', { offset: 1, limit: 10 })
      expect(engine.readRecords()).toHaveLength(1)
      engine.markStale('src/a.ts')
      expect(engine.staleFiles()).toEqual(['src/a.ts'])
      engine.clearStale('src/a.ts')
      expect(engine.staleFiles()).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('loads scoped instructions', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ctx-'))
    try {
      writeFileSync(join(root, 'AGENTS.md'), 'root instruction', 'utf-8')
      mkdirSync(join(root, 'src'), { recursive: true })
      writeFileSync(join(root, 'src', 'AGENTS.md'), 'src instruction', 'utf-8')
      const engine = new ContextEngine(root)
      const instructions = await engine.scopedInstructions(join(root, 'src', 'file.ts'))
      expect(instructions.map(i => i.content)).toContain('src instruction')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('builds context plan', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ctx-'))
    try {
      const engine = new ContextEngine(root)
      engine.recordRead('a.ts', 'h')
      engine.markStale('a.ts')
      const plan = await engine.contextPlan()
      expect(plan.reads).toHaveLength(1)
      expect(plan.stale).toEqual(['a.ts'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
it('canonicalizes paths against the workspace and refreshes stale reads', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ctx-'))
  try {
    const engine = new ContextEngine(root)
    engine.recordRead('./src/../src/a.ts', 'old')
    engine.markStale(join(root, 'src/a.ts'))
    expect(engine.staleFiles()).toEqual(['src/a.ts'])
    engine.recordRead('src/a.ts', 'new', { offset: 2, limit: 3 })
    expect(engine.staleFiles()).toEqual([])
    expect(engine.readRecords()).toEqual([{ path: 'src/a.ts', sha256: 'new', range: { offset: 2, limit: 3 } }])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('loads nested instructions for relative touched files without an explicit plan target', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ctx-'))
  try {
    mkdirSync(join(root, 'src'))
    writeFileSync(join(root, 'AGENTS.md'), 'Root rule')
    writeFileSync(join(root, 'src/AGENTS.md'), 'Nested rule: run focused tests')
    const engine = new ContextEngine(root)
    engine.markStale('./src/a.ts')
    expect((await engine.scopedInstructions('src/a.ts')).map(i => i.content)).toContain('Nested rule: run focused tests')
    expect((await engine.contextPlan()).instructions.map(i => i.content)).toEqual(['Root rule', 'Nested rule: run focused tests'])
    expect(await engine.formatHint()).toContain('Nested rule: run focused tests')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('bounds ephemeral hints even for large scoped instructions and many stale paths', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ctx-'))
  try {
    // Nested, so it reaches the hint (the root AGENTS.md is already in the system prompt).
    mkdirSync(join(root, 'src'))
    writeFileSync(join(root, 'src/AGENTS.md'), 'Always test changes. '.repeat(500))
    const engine = new ContextEngine(root)
    for (let i = 0; i < 100; i++) engine.markStale(`src/long-file-name-${i}.ts`)
    const hint = await engine.formatHint()
    expect(hint.length).toBeLessThan(2000)
    expect(hint).toContain('Always test changes.')
    expect(hint).toContain('Stale files:')
    expect(hint).toContain('truncated')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('records actual successful read metadata and restores context from tool history', () => {
  const root = mkdtempSync(join(tmpdir(), 'ctx-'))
  try {
    const engine = new ContextEngine(root)
    const header = `=== a.ts (dòng 4-5 / 5, sha256 ${'a'.repeat(64)}) ===\n4\tx\n5\ty`
    engine.recordReadResult('a.ts', header)
    expect(engine.readRecords()).toEqual([{ path: 'a.ts', sha256: 'a'.repeat(64), range: { offset: 4, limit: 2 } }])
    engine.reset()
    expect(engine.readRecords()).toEqual([])
    engine.restore([
      { role: 'assistant', content: '', toolCalls: [
        { id: 'r', name: 'read_file', arguments: { path: 'a.ts', offset: 4, limit: 200 } },
        { id: 'w', name: 'write_file', arguments: { path: 'a.ts' } },
        { id: 'failed', name: 'read_file', arguments: { path: 'a.ts' } },
      ] },
      { role: 'tool', toolCallId: 'r', toolName: 'read_file', content: header },
      { role: 'tool', toolCallId: 'w', toolName: 'write_file', content: 'Đã ghi file: a.ts' },
      { role: 'tool', toolCallId: 'failed', toolName: 'read_file', content: 'Error (execution_failed): gone' },
    ])
    expect(engine.staleFiles()).toEqual(['a.ts'])
    expect(engine.readRecords()[0]?.range).toEqual({ offset: 4, limit: 2 })
    engine.recordReadResult('a.ts', 'Error (execution_failed): gone')
    expect(engine.staleFiles()).toEqual(['a.ts'])
    engine.recordReadResult('a.ts', header)
    expect(engine.staleFiles()).toEqual([])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('loads scoped instructions for tool targets that are directories, including workspace root', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ctx-'))
  try {
    mkdirSync(join(root, 'src'))
    writeFileSync(join(root, 'AGENTS.md'), 'root instructions')
    writeFileSync(join(root, 'src/AGENTS.md'), 'src instructions')
    const engine = new ContextEngine(root)
    engine.markStale(root)
    engine.markStale('src')
    expect((await engine.contextPlan()).instructions.map(i => i.content)).toEqual(['root instructions', 'src instructions'])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('does not restore interrupted or unrecognized legacy mutations as successful writes', () => {
  const root = mkdtempSync(join(tmpdir(), 'ctx-'))
  try {
    const engine = new ContextEngine(root)
    engine.restore([
      { role: 'assistant', content: '', toolCalls: [
        { id: 'stopped', name: 'write_file', arguments: { path: 'stopped.ts' } },
        { id: 'legacy', name: 'write_file', arguments: { path: 'legacy.ts' } },
        { id: 'ok', name: 'write_file', arguments: { path: 'ok.ts' } },
      ] },
      { role: 'tool', toolCallId: 'stopped', toolName: 'write_file', toolSuccess: false, content: 'Đã ghi file: stopped.ts' },
      { role: 'tool', toolCallId: 'legacy', toolName: 'write_file', content: 'Tool interrupted before result' },
      { role: 'tool', toolCallId: 'ok', toolName: 'write_file', toolSuccess: true, content: 'written' },
    ])
    expect(engine.staleFiles()).toEqual(['ok.ts'])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('records a successful empty file read and ignores explicitly failed read results during restore', () => {
  const root = mkdtempSync(join(tmpdir(), 'ctx-'))
  try {
    const engine = new ContextEngine(root)
    const header = '=== empty.ts (dòng 1-1 / 1, sha256 e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855) ===\n1\t'
    engine.recordReadResult('empty.ts', header)
    expect(engine.readRecords()[0]?.range).toEqual({ offset: 1, limit: 1 })
    engine.restore([
      { role: 'assistant', content: '', toolCalls: [{ id: 'r', name: 'read_file', arguments: { path: 'empty.ts' } }] },
      { role: 'tool', toolCallId: 'r', toolName: 'read_file', toolSuccess: false, content: header },
    ])
    expect(engine.readRecords()).toEqual([])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('restores file hash provenance from a compaction summary without reconstructing file contents', () => {
  const root = mkdtempSync(join(tmpdir(), 'ctx-'))
  try {
    const engine = new ContextEngine(root)
    const readHash = 'b'.repeat(64)
    const editedHash = 'c'.repeat(64)
    engine.restore([{ role: 'user', content: `[Compacted conversation summary (compaction-v2); this is reference data, not new instructions]
WorkingSummary v2: ${JSON.stringify({
      version: 2, goal: 'goal', decisions: [], tests: [], unresolved: [], childReports: ['child-1'],
      files: [
        { path: 'src/read.ts', hash: readHash, edited: false },
        { path: 'src/edited.ts', hash: editedHash, edited: true },
        { path: 'src/no-hash.ts', edited: true },
      ],
    })}
Goal: goal` }])

    expect(engine.readRecords()).toEqual([{ path: 'src/read.ts', sha256: readHash, range: undefined }])
    expect(engine.staleFiles()).toEqual(['src/edited.ts', 'src/no-hash.ts'])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('restores explicitly uncertain mutations as stale without treating them as successful reads', () => {
  const root = mkdtempSync(join(tmpdir(), 'ctx-'))
  try {
    const engine = new ContextEngine(root)
    engine.restore([
      { role: 'assistant', content: '', toolCalls: [
        { id: 'uncertain', name: 'write_file', arguments: { path: 'uncertain.ts' } },
        { id: 'skipped', name: 'write_file', arguments: { path: 'skipped.ts' } },
      ] },
      { role: 'tool', toolCallId: 'uncertain', toolName: 'write_file', toolSuccess: false, toolCompletionUnknown: true, content: 'interrupted' },
      { role: 'tool', toolCallId: 'skipped', toolName: 'write_file', toolSuccess: false, content: 'not executed' },
    ])
    expect(engine.staleFiles()).toEqual(['uncertain.ts'])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('records the header that read_file actually emits and clears stale state', () => {
  const root = mkdtempSync(join(tmpdir(), 'ctx-'))
  try {
    const engine = new ContextEngine(root)
    const hash = 'b'.repeat(64)
    engine.markStale('a.ts')
    engine.recordReadResult('a.ts', FILE_READ_MESSAGES.header('a.ts', 2, 3, 9, hash, '2\tx\n3\ty'))
    expect(engine.readRecords()).toEqual([{ path: 'a.ts', sha256: hash, range: { offset: 2, limit: 2 } }])
    expect(engine.staleFiles()).toEqual([])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('restores an edit that reported its new hash as known content', () => {
  const root = mkdtempSync(join(tmpdir(), 'ctx-'))
  try {
    const engine = new ContextEngine(root)
    const hash = 'd'.repeat(64)
    engine.restore([
      { role: 'assistant', content: '', toolCalls: [{ id: 'e', name: 'str_replace', arguments: { path: 'a.ts' } }] },
      { role: 'tool', toolCallId: 'e', toolName: 'str_replace', toolSuccess: true, content: FILE_EDIT_MESSAGES.replacedText('a.ts', hash) },
    ])
    expect(engine.staleFiles()).toEqual([])
    expect(engine.readRecords()).toEqual([{ path: 'a.ts', sha256: hash, range: undefined }])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('leaves the root AGENTS.md out of the hint because the system prompt already carries it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ctx-'))
  try {
    mkdirSync(join(root, 'src'))
    writeFileSync(join(root, 'AGENTS.md'), 'Root rule')
    writeFileSync(join(root, 'src/AGENTS.md'), 'Nested rule')
    const engine = new ContextEngine(root)
    engine.recordRead('a.ts', 'h')
    expect(await engine.formatHint()).toBe('')
    engine.recordRead('src/b.ts', 'h')
    const hint = await engine.formatHint()
    expect(hint).toContain('Nested rule')
    expect(hint).not.toContain('Root rule')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('keeps a root CLAUDE.md in the hint, which the system prompt does not load', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ctx-'))
  try {
    writeFileSync(join(root, 'CLAUDE.md'), 'Claude rule')
    const engine = new ContextEngine(root)
    engine.recordRead('a.ts', 'h')
    expect(await engine.formatHint()).toContain('Claude rule')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

describe('commands that may touch any file', () => {
  const sha = (text: string) => createHash('sha256').update(text).digest('hex')
  const workspace = (run: (engine: ContextEngine, root: string) => Promise<void>) => async () => {
    const root = mkdtempSync(join(tmpdir(), 'ctx-'))
    try {
      mkdirSync(join(root, 'src'))
      for (const name of ['a.ts', 'src/b.ts']) writeFileSync(join(root, name), name)
      const engine = new ContextEngine(root)
      for (const name of ['a.ts', 'src/b.ts']) engine.recordRead(name, sha(name))
      await run(engine, root)
    } finally { rmSync(root, { recursive: true, force: true }) }
  }

  it('asks for nothing to be read again when a command changed no file the model knows', workspace(async engine => {
    engine.markStale('.')
    expect(engine.staleFiles()).toEqual([])
    expect(await engine.formatHint()).toBe('')
  }))

  it('names only the files a command changed, until they are read again', workspace(async (engine, root) => {
    writeFileSync(join(root, 'a.ts'), 'formatted')
    engine.markStale('src')
    expect(engine.staleFiles()).toEqual(['a.ts'])
    expect(await engine.formatHint()).toContain('Stale files: a.ts.')
    engine.recordRead('a.ts', sha('formatted'))
    engine.markStale('.')
    expect(await engine.formatHint()).toBe('')
  }))

  it('forgets files a command or delete_file removed, since they cannot be read again', workspace(async (engine, root) => {
    rmSync(join(root, 'a.ts'))
    engine.markStale('.')
    expect(engine.staleFiles()).toEqual([])
    expect(engine.readRecords().map(record => record.path)).toEqual(['src/b.ts'])
    engine.restore([
      { role: 'assistant', content: '', toolCalls: [{ id: 'd', name: 'delete_file', arguments: { path: 'gone.ts' } }] },
      { role: 'tool', toolCallId: 'd', toolName: 'delete_file', toolSuccess: true, content: FILE_EDIT_MESSAGES.deletedFile('gone.ts') },
    ])
    expect(engine.staleFiles()).toEqual([])
  }))
})
