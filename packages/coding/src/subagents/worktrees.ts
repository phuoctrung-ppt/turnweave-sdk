import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  symlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { spawn } from 'node:child_process'

export interface WorktreeManagerOptions {
  worktreeRoot?: string
}

export interface WriterLease {
  id: string
  workspaceRoot: string
  parentRoot: string
  baseCommit?: string
  collectionBaseCommit?: string
  isolated: boolean
  release(): Promise<void>
}

export interface WorktreeChanges {
  lease: WriterLease
  baseCommit?: string
  patch: string
  changedFiles: string[]
}

export type ApplyWorktreeResult =
  | { status: 'applied' | 'no-changes' }
  | { status: 'stale-base' | 'conflict'; message: string }

export type CleanupWorktreeResult =
  | { removed: true }
  | { removed: false; reason: 'uncollected-changes' | 'changes-after-collection' | 'not-isolated' }

interface ManagedLease extends WriterLease {
  collectedHash?: string
  baselineInventory?: Map<string, string>
  released: boolean
}

export class RepositoryMutationQueue {
  private readonly tails = new Map<string, Promise<void>>()

  async run<T>(repositoryId: string, mutation: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(repositoryId) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>(resolveGate => { release = resolveGate })
    const tail = previous.then(() => gate)
    this.tails.set(repositoryId, tail)
    await previous
    try {
      return await mutation()
    } finally {
      release()
      if (this.tails.get(repositoryId) === tail) this.tails.delete(repositoryId)
    }
  }
}

const repositoryMutations = new RepositoryMutationQueue()

export class WorktreeManager {
  readonly parentRoot: string
  private readonly configuredWorktreeRoot: string | undefined
  private generatedWorktreeRoot: string | undefined
  private gitRepository: boolean | undefined
  private fallbackBusy = false
  private readonly fallbackWaiters: Array<() => void> = []
  private readonly leases = new Map<string, ManagedLease>()

  constructor(parentRoot: string, options: WorktreeManagerOptions = {}) {
    this.parentRoot = resolve(parentRoot)
    this.configuredWorktreeRoot = options.worktreeRoot && resolve(options.worktreeRoot)
  }

  get worktreeRoot(): string {
    if (this.configuredWorktreeRoot) return this.configuredWorktreeRoot
    this.generatedWorktreeRoot ??= mkdtempSync(join(tmpdir(), 'keelson-worktrees-'))
    return this.generatedWorktreeRoot
  }

  async acquireWriter(agentId: string): Promise<WriterLease> {
    if (!(await this.isGitRepository())) return this.acquireSerialized(agentId)

    const baseCommit = await git(this.parentRoot, ['rev-parse', 'HEAD'])
    mkdirSync(this.worktreeRoot, { recursive: true })
    const safeId = basename(agentId).replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 40) || 'writer'
    const workspaceRoot = join(this.worktreeRoot, `${safeId}-${randomUUID()}`)
    await git(this.parentRoot, ['worktree', 'add', '--detach', workspaceRoot, baseCommit])
    const collectionBaseCommit = await this.createCollectionBaseline(workspaceRoot, baseCommit)

    const lease = this.makeLease({
      id: randomUUID(),
      workspaceRoot,
      baseCommit,
      collectionBaseCommit,
      isolated: true,
      release: async () => undefined,
    })
    this.leases.set(lease.id, lease)
    return lease
  }

  acquireReadOnly(agentId: string): WriterLease {
    return {
      id: `readonly-${agentId}-${randomUUID()}`,
      workspaceRoot: this.parentRoot,
      parentRoot: this.parentRoot,
      isolated: false,
      release: async () => undefined,
    }
  }

  async collect(leaseInput: WriterLease): Promise<WorktreeChanges> {
    const lease = this.owned(leaseInput)
    if (!lease.isolated) {
      const after = inventory(this.parentRoot)
      return {
        lease,
        baseCommit: lease.baseCommit,
        patch: '',
        changedFiles: changedInventoryPaths(lease.baselineInventory ?? new Map(), after),
      }
    }

    await git(lease.workspaceRoot, ['add', '--intent-to-add', '--all'])
    const collectionBase = lease.collectionBaseCommit ?? lease.baseCommit
    if (!collectionBase) throw new Error('Worktree lease has no collection base')
    const patch = await git(lease.workspaceRoot, ['diff', '--binary', '--full-index', '--no-ext-diff', collectionBase, '--'], true)
    const names = await git(lease.workspaceRoot, ['diff', '--name-only', '-z', collectionBase, '--'], true)
    const changedFiles = names.split('\0').filter(Boolean).sort((left, right) => left.localeCompare(right))
    lease.collectedHash = digest(patch)
    return { lease, baseCommit: lease.baseCommit, patch, changedFiles }
  }

  async apply(changes: WorktreeChanges): Promise<ApplyWorktreeResult> {
    const lease = this.owned(changes.lease)
    if (!lease.isolated || changes.patch === '') return { status: 'no-changes' }
    const repositoryId = await this.repositoryId()
    return repositoryMutations.run(repositoryId, async () => {
      const currentBase = await git(this.parentRoot, ['rev-parse', 'HEAD'])
      if (!changes.baseCommit || currentBase !== changes.baseCommit) {
        return {
          status: 'stale-base',
          message: `Parent moved from ${changes.baseCommit ?? 'unknown'} to ${currentBase}; child patch was not applied.`,
        }
      }

      const check = await tryGit(this.parentRoot, ['apply', '--check', '--binary', '-'], changes.patch)
      if (!check.ok) {
        return { status: 'conflict', message: 'Child patch conflicts with the current parent working tree; no files were changed.' }
      }
      const baseAfterCheck = await git(this.parentRoot, ['rev-parse', 'HEAD'])
      if (baseAfterCheck !== changes.baseCommit) {
        return {
          status: 'stale-base',
          message: `Parent moved from ${changes.baseCommit} to ${baseAfterCheck} during validation; child patch was not applied.`,
        }
      }
      const applied = await tryGit(this.parentRoot, ['apply', '--binary', '-'], changes.patch)
      if (!applied.ok) {
        return { status: 'conflict', message: 'Parent changed while applying the child patch; no automatic overwrite was attempted.' }
      }
      return { status: 'applied' }
    })
  }

  async cleanup(leaseInput: WriterLease): Promise<CleanupWorktreeResult> {
    const lease = this.owned(leaseInput)
    if (!lease.isolated) {
      await lease.release()
      return { removed: false, reason: 'not-isolated' }
    }
    if (!existsSync(lease.workspaceRoot)) {
      this.leases.delete(lease.id)
      return { removed: true }
    }

    const status = await git(lease.workspaceRoot, ['status', '--porcelain=v1', '--untracked-files=all'], true)
    const collectionBase = lease.collectionBaseCommit ?? lease.baseCommit
    const currentPatch = collectionBase
      ? await git(lease.workspaceRoot, ['diff', '--binary', '--full-index', '--no-ext-diff', collectionBase, '--'], true)
      : ''
    if (status !== '' || currentPatch !== '') {
      if (!lease.collectedHash) return { removed: false, reason: 'uncollected-changes' }
      await git(lease.workspaceRoot, ['add', '--intent-to-add', '--all'])
      const collectedPatch = collectionBase
        ? await git(lease.workspaceRoot, ['diff', '--binary', '--full-index', '--no-ext-diff', collectionBase, '--'], true)
        : ''
      if (digest(collectedPatch) !== lease.collectedHash) {
        return { removed: false, reason: 'changes-after-collection' }
      }
      await git(this.parentRoot, ['worktree', 'remove', '--force', lease.workspaceRoot])
    } else {
      await git(this.parentRoot, ['worktree', 'remove', lease.workspaceRoot])
    }
    this.leases.delete(lease.id)
    return { removed: true }
  }

  private async isGitRepository(): Promise<boolean> {
    if (this.gitRepository !== undefined) return this.gitRepository
    const result = await tryGit(this.parentRoot, ['rev-parse', '--is-inside-work-tree'])
    this.gitRepository = result.ok && result.stdout.trim() === 'true'
    return this.gitRepository
  }

  private async acquireSerialized(agentId: string): Promise<WriterLease> {
    while (this.fallbackBusy) await new Promise<void>(resolveWaiter => this.fallbackWaiters.push(resolveWaiter))
    this.fallbackBusy = true
    const lease = this.makeLease({
      id: `serial-${agentId}-${randomUUID()}`,
      workspaceRoot: this.parentRoot,
      isolated: false,
      baselineInventory: inventory(this.parentRoot),
      release: async () => {
        if (lease.released) return
        lease.released = true
        this.fallbackBusy = false
        this.fallbackWaiters.shift()?.()
      },
    })
    this.leases.set(lease.id, lease)
    return lease
  }

  private makeLease(input: Omit<ManagedLease, 'parentRoot' | 'released'>): ManagedLease {
    return { ...input, parentRoot: this.parentRoot, released: false }
  }

  private owned(lease: WriterLease): ManagedLease {
    const managed = this.leases.get(lease.id)
    if (!managed || managed.workspaceRoot !== lease.workspaceRoot) throw new Error('Unknown or expired worktree lease')
    return managed
  }

  private async createCollectionBaseline(workspaceRoot: string, baseCommit: string): Promise<string> {
    const parentPatch = await git(this.parentRoot, ['diff', '--binary', '--full-index', '--no-ext-diff', baseCommit, '--'], true)
    if (parentPatch !== '') {
      const applied = await tryGit(workspaceRoot, ['apply', '--binary', '-'], parentPatch)
      if (!applied.ok) throw new Error('Could not mirror the parent working tree into the child worktree')
    }
    const untracked = await git(this.parentRoot, ['ls-files', '--others', '--exclude-standard', '-z'], true)
    for (const path of untracked.split('\0').filter(Boolean)) copyWorkspaceEntry(this.parentRoot, workspaceRoot, path)
    await git(workspaceRoot, ['add', '--all'])
    await git(workspaceRoot, [
      '-c', 'user.name=keelson',
      '-c', 'user.email=keelson@local',
      'commit', '--allow-empty', '-qm', 'keelson worktree baseline',
    ])
    return git(workspaceRoot, ['rev-parse', 'HEAD'])
  }

  private async repositoryId(): Promise<string> {
    const commonDir = await git(this.parentRoot, ['rev-parse', '--git-common-dir'])
    return resolve(isAbsolute(commonDir) ? commonDir : join(this.parentRoot, commonDir))
  }
}

interface CommandResult {
  ok: boolean
  stdout: string
  stderr: string
}

async function git(cwd: string, args: string[], allowEmpty = false): Promise<string> {
  const result = await tryGit(cwd, args)
  if (!result.ok) throw new Error(`Git command failed: git ${args[0] ?? ''}${result.stderr ? ` (${firstLine(result.stderr)})` : ''}`)
  return allowEmpty ? result.stdout : result.stdout.trim()
}

function tryGit(cwd: string, args: string[], input?: string): Promise<CommandResult> {
  return new Promise(resolveCommand => {
    const child = spawn('git', args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.once('error', error => resolveCommand({ ok: false, stdout, stderr: error.message }))
    child.once('close', code => resolveCommand({ ok: code === 0, stdout, stderr }))
    child.stdin.end(input)
  })
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function firstLine(value: string): string {
  return value.trim().split('\n', 1)[0] ?? 'unknown error'
}

function copyWorkspaceEntry(sourceRoot: string, targetRoot: string, path: string): void {
  const source = resolve(sourceRoot, path)
  const target = resolve(targetRoot, path)
  const sourceRelative = relative(sourceRoot, source)
  const targetRelative = relative(targetRoot, target)
  if (sourceRelative === '..' || sourceRelative.startsWith(`..${sep}`)
    || targetRelative === '..' || targetRelative.startsWith(`..${sep}`)) {
    throw new Error(`Unsafe untracked path: ${path}`)
  }
  mkdirSync(dirname(target), { recursive: true })
  const stat = lstatSync(source)
  if (stat.isSymbolicLink()) symlinkSync(readlinkSync(source), target)
  else {
    copyFileSync(source, target)
    chmodSync(target, stat.mode)
  }
}

function inventory(root: string): Map<string, string> {
  const found = new Map<string, string>()
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory() && ['.git', 'node_modules', '.superpowers'].includes(entry.name)) continue
      const absolute = join(directory, entry.name)
      const path = relative(root, absolute).split(sep).join('/')
      if (entry.isDirectory()) walk(absolute)
      else if (entry.isSymbolicLink()) found.set(path, `link:${readlinkSync(absolute)}`)
      else {
        const stat = lstatSync(absolute)
        found.set(path, `${stat.mode}:${digest(readFileSync(absolute).toString('binary'))}`)
      }
    }
  }
  walk(root)
  return found
}

function changedInventoryPaths(before: Map<string, string>, after: Map<string, string>): string[] {
  const paths = new Set([...before.keys(), ...after.keys()])
  return [...paths].filter(path => before.get(path) !== after.get(path)).sort((left, right) => left.localeCompare(right))
}

export function createWorktreeManager(parentRoot: string, options?: WorktreeManagerOptions): WorktreeManager {
  return new WorktreeManager(parentRoot, options)
}
