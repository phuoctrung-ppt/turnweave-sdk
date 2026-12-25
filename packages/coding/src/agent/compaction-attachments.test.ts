import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ModelMessage } from '../contracts/model.js'
import { MAX_READ_BYTES, sha256 } from '../tools/file-read.js'
import { editedPaths, renderRecentFiles } from './compaction-attachments.js'

const call = (id: string, name: string, args: Record<string, unknown>): ModelMessage =>
  ({ role: 'assistant', content: '', toolCalls: [{ id, name, arguments: args }] })
const result = (id: string, name: string, ok: boolean, content = 'out'): ModelMessage =>
  ({ role: 'tool', toolCallId: id, toolName: name, toolSuccess: ok, content })
const sha = (text: string) => createHash('sha256').update(text).digest('hex')

describe('re-attached files', () => {
  let base: string, root: string
  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), 'attach-'))
    root = join(base, 'root'); mkdirSync(root)
    writeFileSync(join(root, 'a.ts'), 'A')
    writeFileSync(join(root, 'b.ts'), 'B'.repeat(10_000))
    writeFileSync(join(root, 'c.bin'), 'x\0y')
    symlinkSync(join(root, 'a.ts'), join(root, 'link'))
    writeFileSync(join(base, 'outside.ts'), 'O')
    mkdirSync(join(root, 'dir'))
  })
  afterAll(() => rmSync(base, { recursive: true, force: true }))

  it('inlines recent files with their hash, newest first, within limits', () => {
    const text = renderRecentFiles(root, ['b.ts', 'a.ts', 'c.bin', 'link', '../outside.ts', 'gone.ts', 'dir'])
    expect(text).toContain(`=== b.ts (sha256 ${sha('B'.repeat(10_000))}) ===`)
    expect(text).toContain('[truncated; read_file for the rest]')
    expect(text).toContain(`=== a.ts (sha256 ${sha('A')}) ===\nA`)
    expect(text.indexOf('=== b.ts')).toBeLessThan(text.indexOf('=== a.ts'))
    for (const skipped of ['c.bin', 'link', 'outside.ts', 'gone.ts', 'dir']) expect(text).not.toContain(`=== ${skipped}`)
    expect(text.startsWith('Current content of files you edited earlier')).toBe(true)
  })

  it('skips a file reached through a symlinked directory that leaves the root', () => {
    mkdirSync(join(base, 'elsewhere'))
    writeFileSync(join(base, 'elsewhere', 'secret.ts'), 'SECRET')
    symlinkSync(join(base, 'elsewhere'), join(root, 'linked-dir'))
    const text = renderRecentFiles(root, ['linked-dir/secret.ts', 'a.ts'])
    expect(text).not.toContain('SECRET')
    expect(text).toContain('=== a.ts')
  })

  it('never splits a character when truncating', () => {
    writeFileSync(join(root, 'viet.md'), 'ế'.repeat(5_000)) // 3 bytes each; 8192 is not a multiple of 3
    const text = renderRecentFiles(root, ['viet.md'])
    expect(text).toContain('[truncated; read_file for the rest]')
    expect(text).not.toContain('\uFFFD')
  })

  it('gives the hash the edit tools compare with, even for invalid UTF-8', () => {
    const bytes = Buffer.from([0x61, 0xff, 0x62])
    writeFileSync(join(root, 'latin1.txt'), bytes)
    expect(renderRecentFiles(root, ['latin1.txt'])).toContain(`(sha256 ${sha256(bytes.toString('utf8'))})`)
  })

  it('skips files read_file would refuse as too large', () => {
    writeFileSync(join(root, 'huge.log'), Buffer.alloc(MAX_READ_BYTES + 1, 'a'))
    expect(renderRecentFiles(root, ['huge.log', 'a.ts'])).not.toContain('=== huge')
  })

  it('respects the file count and total size limits', () => {
    expect(renderRecentFiles(root, ['a.ts', 'b.ts'], { files: 1, bytesPerFile: 8192, totalBytes: 24576 })).not.toContain('=== b.ts')
    expect(renderRecentFiles(root, ['b.ts', 'a.ts'], { files: 3, bytesPerFile: 8192, totalBytes: 8192 })).not.toContain('=== a.ts')
  })

  it('returns an empty string when nothing qualifies', () => expect(renderRecentFiles(root, ['gone.ts'])).toBe(''))

  it('lists successfully edited paths, most recent first', () => {
    expect(editedPaths([call('1', 'write_file', { path: 'a.ts' }), result('1', 'write_file', true),
      call('2', 'apply_patch', { path: 'b.ts' }), result('2', 'apply_patch', true),
      call('3', 'write_file', { path: 'a.ts' }), result('3', 'write_file', true),
      call('4', 'write_file', { path: 'z.ts' }), result('4', 'write_file', false)])).toEqual(['a.ts', 'b.ts'])
  })
})
