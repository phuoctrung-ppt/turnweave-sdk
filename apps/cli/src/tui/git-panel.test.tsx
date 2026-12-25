import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, it } from 'vitest'
import { readGitSummary } from './git-panel.js'

describe('git panel', () => {
  it('shows branch, untracked/changed files and diff counts without mutating the repo', async () => {
    const root = mkdtempSync(join(tmpdir(), 'git-panel-'))
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
    try {
      git('init', '-q', '-b', 'review'); git('config', 'user.name', 'Review Fixture'); git('config', 'user.email', 'fixture@example.invalid')
      writeFileSync(join(root, 'a.txt'), 'one\n'); git('add', 'a.txt'); git('-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'fixture')
      writeFileSync(join(root, 'a.txt'), 'one\ntwo\n'); writeFileSync(join(root, 'new.txt'), 'new')
      const before = git('status', '--porcelain=v1')
      const summary = await readGitSummary(root)
      expect(summary?.branch).toBe('review')
      expect(summary?.changes.map(c => c.path)).toEqual(['a.txt', 'new.txt'])
      expect(summary?.diff).toContain('1 insertion')
      expect(git('status', '--porcelain=v1')).toBe(before)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
  it('returns no panel outside a git repository', async () => {
    const root = mkdtempSync(join(tmpdir(), 'git-panel-'))
    try { expect(await readGitSummary(root)).toBeUndefined() } finally { rmSync(root, { recursive: true, force: true }) }
  })
})
