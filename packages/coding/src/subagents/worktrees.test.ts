import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { RepositoryMutationQueue, WorktreeManager } from './worktrees.js'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

function createRepo(): string {
  const root = mkdtempSync(join(tmpdir(), 'keelson-t20-repo-'))
  roots.push(root)
  git(root, 'init', '-q')
  git(root, 'config', 'user.name', 'T20 Test')
  git(root, 'config', 'user.email', 't20@example.test')
  writeFileSync(join(root, 'shared.txt'), 'base\n')
  writeFileSync(join(root, 'notes.txt'), 'original notes\n')
  git(root, 'add', '.')
  git(root, 'commit', '-qm', 'base')
  return root
}

describe('WorktreeManager (T20)', () => {
  it('gives concurrent writers different isolated working trees', async () => {
    const repo = createRepo()
    const worktreeRoot = mkdtempSync(join(tmpdir(), 'keelson-t20-worktrees-'))
    roots.push(worktreeRoot)
    const manager = new WorktreeManager(repo, { worktreeRoot })

    const [first, second] = await Promise.all([
      manager.acquireWriter('writer-a'),
      manager.acquireWriter('writer-b'),
    ])

    expect(first.workspaceRoot).not.toBe(repo)
    expect(second.workspaceRoot).not.toBe(repo)
    expect(first.workspaceRoot).not.toBe(second.workspaceRoot)
    writeFileSync(join(first.workspaceRoot, 'shared.txt'), 'from a\n')
    writeFileSync(join(second.workspaceRoot, 'shared.txt'), 'from b\n')
    expect(readFileSync(join(repo, 'shared.txt'), 'utf8')).toBe('base\n')
  })

  it('rejects a result when the parent commit no longer matches its base', async () => {
    const repo = createRepo()
    const manager = new WorktreeManager(repo, { worktreeRoot: mkdtempSync(join(tmpdir(), 'keelson-t20-worktrees-')) })
    roots.push(manager.worktreeRoot)
    const lease = await manager.acquireWriter('writer')
    writeFileSync(join(lease.workspaceRoot, 'shared.txt'), 'child change\n')
    const changes = await manager.collect(lease)

    writeFileSync(join(repo, 'notes.txt'), 'new parent commit\n')
    git(repo, 'add', 'notes.txt')
    git(repo, 'commit', '-qm', 'parent moved')

    const result = await manager.apply(changes)
    expect(result.status).toBe('stale-base')
    expect(readFileSync(join(repo, 'shared.txt'), 'utf8')).toBe('base\n')
    expect(existsSync(lease.workspaceRoot)).toBe(true)
  })

  it('reports a conflict without overwriting user changes', async () => {
    const repo = createRepo()
    const manager = new WorktreeManager(repo, { worktreeRoot: mkdtempSync(join(tmpdir(), 'keelson-t20-worktrees-')) })
    roots.push(manager.worktreeRoot)
    const lease = await manager.acquireWriter('writer')
    writeFileSync(join(lease.workspaceRoot, 'shared.txt'), 'child change\n')
    const changes = await manager.collect(lease)

    writeFileSync(join(repo, 'shared.txt'), 'user change\n')
    const result = await manager.apply(changes)

    expect(result.status).toBe('conflict')
    expect(readFileSync(join(repo, 'shared.txt'), 'utf8')).toBe('user change\n')
    expect(existsSync(lease.workspaceRoot)).toBe(true)
  })

  it('applies a non-conflicting patch and preserves unrelated uncommitted changes', async () => {
    const repo = createRepo()
    const manager = new WorktreeManager(repo, { worktreeRoot: mkdtempSync(join(tmpdir(), 'keelson-t20-worktrees-')) })
    roots.push(manager.worktreeRoot)
    const lease = await manager.acquireWriter('writer')
    writeFileSync(join(lease.workspaceRoot, 'shared.txt'), 'child change\n')
    const changes = await manager.collect(lease)

    writeFileSync(join(repo, 'notes.txt'), 'user notes\n')
    const result = await manager.apply(changes)

    expect(result.status).toBe('applied')
    expect(readFileSync(join(repo, 'shared.txt'), 'utf8')).toBe('child change\n')
    expect(readFileSync(join(repo, 'notes.txt'), 'utf8')).toBe('user notes\n')
    expect(changes.changedFiles).toEqual(['shared.txt'])
  })

  it('does not delete a dirty worktree before its changes are collected', async () => {
    const repo = createRepo()
    const manager = new WorktreeManager(repo, { worktreeRoot: mkdtempSync(join(tmpdir(), 'keelson-t20-worktrees-')) })
    roots.push(manager.worktreeRoot)
    const lease = await manager.acquireWriter('writer')
    writeFileSync(join(lease.workspaceRoot, 'shared.txt'), 'uncollected\n')

    const cleanup = await manager.cleanup(lease)

    expect(cleanup).toEqual({ removed: false, reason: 'uncollected-changes' })
    expect(existsSync(lease.workspaceRoot)).toBe(true)
  })

  it('collects committed child changes relative to the original lease base', async () => {
    const repo = createRepo()
    const manager = new WorktreeManager(repo, { worktreeRoot: mkdtempSync(join(tmpdir(), 'keelson-t20-worktrees-')) })
    roots.push(manager.worktreeRoot)
    const lease = await manager.acquireWriter('writer')
    writeFileSync(join(lease.workspaceRoot, 'shared.txt'), 'committed child change\n')
    git(lease.workspaceRoot, 'add', 'shared.txt')
    git(lease.workspaceRoot, '-c', 'user.name=T20 Test', '-c', 'user.email=t20@example.test', 'commit', '-qm', 'child change')

    const changes = await manager.collect(lease)
    const result = await manager.apply(changes)

    expect(changes.changedFiles).toEqual(['shared.txt'])
    expect(result.status).toBe('applied')
    expect(readFileSync(join(repo, 'shared.txt'), 'utf8')).toBe('committed child change\n')
  })

  it('round-trips empty and binary untracked files through the child patch', async () => {
    const repo = createRepo()
    const manager = new WorktreeManager(repo, { worktreeRoot: mkdtempSync(join(tmpdir(), 'keelson-t20-worktrees-')) })
    roots.push(manager.worktreeRoot)
    const lease = await manager.acquireWriter('writer')
    const binary = Buffer.from([0, 255, 1, 254, 2, 253])
    writeFileSync(join(lease.workspaceRoot, 'empty.txt'), '')
    writeFileSync(join(lease.workspaceRoot, 'binary.dat'), binary)

    const changes = await manager.collect(lease)
    const result = await manager.apply(changes)

    expect(changes.changedFiles).toEqual(['binary.dat', 'empty.txt'])
    expect(result.status).toBe('applied')
    expect(readFileSync(join(repo, 'empty.txt'))).toHaveLength(0)
    expect(readFileSync(join(repo, 'binary.dat'))).toEqual(binary)
  })

  it('serializes writers when the workspace is not a Git repository', async () => {
    const root = mkdtempSync(join(tmpdir(), 'keelson-t20-nongit-'))
    roots.push(root)
    const manager = new WorktreeManager(root)
    const first = await manager.acquireWriter('writer-a')
    let secondAcquired = false
    const pending = manager.acquireWriter('writer-b').then(lease => {
      secondAcquired = true
      return lease
    })

    await Promise.resolve()
    expect(secondAcquired).toBe(false)
    await first.release()
    const second = await pending
    expect(second.workspaceRoot).toBe(root)
    await second.release()
  })

  it('reports files changed by a serialized non-Git writer', async () => {
    const root = mkdtempSync(join(tmpdir(), 'keelson-t20-nongit-'))
    roots.push(root)
    writeFileSync(join(root, 'existing.txt'), 'before\n')
    const manager = new WorktreeManager(root)
    const lease = await manager.acquireWriter('writer')
    writeFileSync(join(root, 'existing.txt'), 'after\n')
    writeFileSync(join(root, 'new.txt'), 'new\n')

    const changes = await manager.collect(lease)

    expect(changes.changedFiles).toEqual(['existing.txt', 'new.txt'])
    await lease.release()
  })
})

describe('RepositoryMutationQueue', () => {
  it('does not start a second mutation for the same repository until the first finishes', async () => {
    const queue = new RepositoryMutationQueue()
    let releaseFirst!: () => void
    const gate = new Promise<void>(resolve => { releaseFirst = resolve })
    let secondStarted = false
    const first = queue.run('/repo/common.git', () => gate)
    const second = queue.run('/repo/common.git', async () => { secondStarted = true })

    await Promise.resolve()
    expect(secondStarted).toBe(false)
    releaseFirst()
    await Promise.all([first, second])
    expect(secondStarted).toBe(true)
  })
})
