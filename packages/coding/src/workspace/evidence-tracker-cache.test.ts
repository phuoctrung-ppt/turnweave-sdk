import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, writeFileSync, rmSync, utimesSync, statSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

const reads = vi.hoisted(() => ({ count: 0 }))
vi.mock('fs', async importOriginal => {
  const actual = await importOriginal<typeof import('fs')>()
  return { ...actual, readFileSync: ((...args: Parameters<typeof actual.readFileSync>) => { reads.count++; return actual.readFileSync(...args) }) as typeof actual.readFileSync }
})

const { WorkspaceEvidenceTracker } = await import('./evidence-tracker.js')

describe('WorkspaceEvidenceTracker content cache', () => {
  let root: string
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'ws-cache-')); reads.count = 0 })
  afterEach(() => { rmSync(root, { recursive: true, force: true }) })

  it('does not reread files whose stat is unchanged', () => {
    writeFileSync(join(root, 'a.txt'), 'hello')
    writeFileSync(join(root, 'b.txt'), 'world')
    const tracker = new WorkspaceEvidenceTracker(root, { ignore: [] })
    const first = tracker.snapshot()
    reads.count = 0
    expect(tracker.changedSince(first)).toBe(false)
    tracker.snapshot()
    expect(reads.count).toBe(0)
  })

  it('rehashes a same-size rewrite even when mtime is restored', () => {
    const file = join(root, 'a.txt')
    writeFileSync(file, 'hello')
    const tracker = new WorkspaceEvidenceTracker(root, { ignore: [] })
    const first = tracker.snapshot()
    const { atime, mtime } = statSync(file)
    writeFileSync(file, 'HELLO')
    utimesSync(file, atime, mtime)
    expect(tracker.changedSince(first)).toBe(true)
  })

  it('compares against a snapshot the caller already took', () => {
    writeFileSync(join(root, 'a.txt'), 'hello')
    const tracker = new WorkspaceEvidenceTracker(root, { ignore: [] })
    const before = tracker.snapshot()
    writeFileSync(join(root, 'a.txt'), 'changed')
    const after = tracker.snapshot()
    expect(WorkspaceEvidenceTracker.differs(before, after)).toBe(true)
    expect(WorkspaceEvidenceTracker.differs(after, tracker.snapshot())).toBe(false)
  })
})
