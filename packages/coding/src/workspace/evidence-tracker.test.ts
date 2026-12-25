import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, symlinkSync, unlinkSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { WorkspaceEvidenceTracker } from './evidence-tracker.js'

describe('WorkspaceEvidenceTracker', () => {
  let root: string
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'ws-')) })
  afterEach(() => { rmSync(root, { recursive: true, force: true }) })

  it('snapshots files', () => {
    writeFileSync(join(root, 'a.txt'), 'hello')
    mkdirSync(join(root, 'sub'))
    writeFileSync(join(root, 'sub', 'b.txt'), 'world')
    const t = new WorkspaceEvidenceTracker(root, { ignore: [] })
    const snap = t.snapshot()
    expect(snap.files.size).toBe(2)
    expect(snap.files.has('a.txt')).toBe(true)
  })

  it('respects ignore list', () => {
    mkdirSync(join(root, 'node_modules'))
    writeFileSync(join(root, 'node_modules', 'x.js'), 'x')
    writeFileSync(join(root, 'a.txt'), 'hello')
    const t = new WorkspaceEvidenceTracker(root)
    const snap = t.snapshot()
    expect(snap.files.has('a.txt')).toBe(true)
    expect(snap.files.has(join('node_modules', 'x.js'))).toBe(false)
  })

  it('detects changes', () => {
    writeFileSync(join(root, 'a.txt'), 'hello')
    const t = new WorkspaceEvidenceTracker(root, { ignore: [] })
    const snap = t.snapshot()
    expect(t.changedSince(snap)).toBe(false)
    writeFileSync(join(root, 'a.txt'), 'changed')
    expect(t.changedSince(snap)).toBe(true)
  })

  it('detects added files', () => {
    writeFileSync(join(root, 'a.txt'), 'hello')
    const t = new WorkspaceEvidenceTracker(root, { ignore: [] })
    const snap = t.snapshot()
    writeFileSync(join(root, 'b.txt'), 'new')
    expect(t.changedSince(snap)).toBe(true)
  })

  it('manifest lists tracked files', () => {
    writeFileSync(join(root, 'a.txt'), 'hello')
    const t = new WorkspaceEvidenceTracker(root, { ignore: [] })
    expect(t.manifest()).toEqual(['a.txt'])
  })

  it('does not follow symlinks outside the workspace or cycles back into it', () => {
    const outside = mkdtempSync(join(tmpdir(), 'ws-outside-'))
    try {
      writeFileSync(join(outside, 'private.txt'), 'outside')
      writeFileSync(join(root, 'source.ts'), 'inside')
      symlinkSync(outside, join(root, 'escape'))
      symlinkSync(root, join(root, 'cycle'))
      expect(new WorkspaceEvidenceTracker(root, { ignore: [] }).manifest()).toEqual(['cycle', 'escape', 'source.ts'])
    } finally { rmSync(outside, { recursive: true, force: true }) }
  })
})


it('retains mandatory runtime/dependency ignores with custom project ignores', () => {
  const root = mkdtempSync(join(tmpdir(), 'ws-ignore-'))
  try {
    for (const folder of ['node_modules', '.git', '.cache']) {
      mkdirSync(join(root, folder)); writeFileSync(join(root, folder, 'file'), 'runtime')
    }
    writeFileSync(join(root, 'source.ts'), 'source')
    expect(new WorkspaceEvidenceTracker(root, { ignore: ['custom'] }).manifest()).toEqual(['source.ts'])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('invalidates evidence when project configuration changes', () => {
  const root = mkdtempSync(join(tmpdir(), 'ws-config-'))
  try {
    mkdirSync(join(root, '.keelson'))
    const config = join(root, '.keelson', 'config.json')
    writeFileSync(config, '{"agent":{"contextWindow":8192}}')
    const tracker = new WorkspaceEvidenceTracker(root)
    const before = tracker.snapshot()
    writeFileSync(config, '{"agent":{"contextWindow":16384}}')
    expect(tracker.changedSince(before)).toBe(true)
  } finally { rmSync(root, { recursive: true, force: true }) }
})


it('invalidates checks when a source symlink is retargeted without changing its targets', () => {
  const root = mkdtempSync(join(tmpdir(), 'ws-symlink-'))
  try {
    writeFileSync(join(root, 'a.json'), '{"mode":"a"}')
    writeFileSync(join(root, 'b.json'), '{"mode":"b"}')
    symlinkSync('a.json', join(root, 'config.json'))
    const tracker = new WorkspaceEvidenceTracker(root)
    const before = tracker.snapshot()
    unlinkSync(join(root, 'config.json')); symlinkSync('b.json', join(root, 'config.json'))
    expect(tracker.changedSince(before)).toBe(true)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('distinguishes a symlink from a regular file containing the serialized target', () => {
  const root = mkdtempSync(join(tmpdir(), 'ws-link-type-'))
  try {
    writeFileSync(join(root, 'target.json'), '{}')
    symlinkSync('target.json', join(root, 'config.json'))
    const tracker = new WorkspaceEvidenceTracker(root)
    const before = tracker.snapshot()
    unlinkSync(join(root, 'config.json')); writeFileSync(join(root, 'config.json'), 'symlink:target.json')
    expect(tracker.changedSince(before)).toBe(true)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
