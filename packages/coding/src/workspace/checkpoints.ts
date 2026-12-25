import { createHash, randomUUID } from 'node:crypto'
import { realpath, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { CheckpointFile } from './checkpoint-file.ts'
import { withFileLock } from './file-lock.ts'
import { dirname, join } from 'node:path'

/** A file that a tool or command has written or deleted. */
export type Written = {
  /** Shell snapshots may include concurrent edits from other programs. */
  source?: 'tool' | 'shell'
  /** The real place of the file. */
  full: string
  /** Relative to the project. */
  path: string
  /** Undefined when the file was created. */
  before?: Uint8Array
  /** SHA-256 of what was written. Undefined when the file was deleted. */
  after?: string
  /** The permissions of a deleted file. */
  mode?: number
}
export type Checkpoint = {
  id: string
  title: string
  at: string
  changes: Written[]
  /** Shell commands may have other effects outside tracked files. */
  commands: number
}
/** Older checkpoints are dropped when the files kept for them take more memory than this. */
const MAX_BYTES = 100 * 1024 * 1024

export const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

/** What the agent changed since it started, one checkpoint for each question that changed something. */
export class Checkpoints {
  private all: Checkpoint[] = []
  constructor(private readonly maxBytes = MAX_BYTES) {}

  private storage?: CheckpointFile
  private revision?: string
  private pending = Promise.resolve()

  static async open(root: string, file: string, maxBytes = MAX_BYTES) {
    const history = new Checkpoints(maxBytes)
    history.storage = new CheckpointFile(await realpath(root), file)
    await history.refresh()
    return history
  }

  private serialize<T>(work: () => Promise<T>) {
    const result = this.pending.then(work)
    this.pending = result.then(
      () => {},
      () => {},
    )
    return result
  }

  async refresh() {
    const store = this.storage
    if (!store) return
    await this.serialize(async () => {
      const { entries, revision } = await store.read()
      this.all = entries
      this.revision = revision
      this.trim()
    })
  }

  /** Newest first. */
  list(): readonly Checkpoint[] {
    return this.all.filter(({ changes }) => changes.length).reverse()
  }

  /** The files that `undo` would change. `deleted`: gone now, as far as the history knows. */
  preview(id: string) {
    const from = this.all.findIndex(item => item.id === id)
    if (from < 0) throw Error('This checkpoint is gone')
    const files = new Map<string, { source: 'shell' | 'tool'; deleted: boolean }>()
    for (const checkpoint of this.all.slice(from)) {
      for (const { path, source = 'tool', after } of checkpoint.changes) {
        files.set(path, { source: files.get(path)?.source === 'shell' ? 'shell' : source, deleted: after === undefined })
      }
    }
    return [...files].map(([path, file]) => ({ path, ...file }))
  }

  /** Gets what the tools do for one question. */
  start(title: string) {
    const checkpoint: Checkpoint = {
      id: randomUUID(),
      title,
      at: new Date().toISOString(),
      changes: [],
      commands: 0,
    }
    const store = this.storage
    let activeId = checkpoint.id
    const append = (changes?: Written[]) => {
      const apply = (entry: Checkpoint) => {
        if (changes) entry.changes.push(...changes)
        else entry.commands++
        this.trim()
      }
      if (!store) {
        if (!this.all.includes(checkpoint)) this.all.push(checkpoint)
        apply(checkpoint)
        return
      }
      return this.serialize(() =>
        withFileLock(store.file, async () => {
          const { entries } = await store.read()
          this.all = entries
          // Interleaved turns form separate undo steps to preserve chronological order.
          let last = entries.at(-1)
          if (!last || last.id !== activeId) {
            activeId = randomUUID()
            last = { ...checkpoint, id: activeId, changes: [] }
            entries.push(last)
          }
          apply(last)
          this.revision = await store.write(entries)
        }),
      )
    }
    return { wrote: (...changes: Written[]) => append(changes), ran: () => append() }
  }

  /**
   * Takes back the files as they were before this question, so later questions are undone too. Checks for conflicts before touching
   * anything when a file is no longer as the agent left it.
   */
  async undo(id: string, confirmedShellPaths: readonly string[] = []): Promise<{ paths: string[]; commands: number }> {
    const store = this.storage
    if (!store) return this.restore(id, confirmedShellPaths)
    const reviewed = this.revision
    return this.serialize(() =>
      withFileLock(store.file, async () => {
        const { revision, entries } = await store.read()
        if (revision !== reviewed) throw Error('Checkpoint history changed. Review the files again before undo.')
        this.all = entries
        const result = await this.restore(id, confirmedShellPaths)
        this.revision = await store.write(this.all)
        return result
      }),
    )
  }

  private async restore(id: string, confirmedShellPaths: readonly string[]) {
    const from = this.all.findIndex(checkpoint => checkpoint.id === id)
    if (from < 0) throw Error('This checkpoint is gone')
    const approved = new Set(confirmedShellPaths)
    if (this.preview(id).some(file => file.source === 'shell' && !approved.has(file.path))) {
      throw Error('Review and confirm shell changes before restoring files')
    }
    const undone = this.all.slice(from)
    const files = new Map<string, { path: string; expected?: string; before?: Uint8Array; mode?: number; broken: boolean }>()
    for (const { full, path, before, after, mode } of undone.flatMap(({ changes }) => changes).reverse()) {
      const later = files.get(full)
      files.set(full, {
        path,
        before,
        mode: mode ?? later?.mode,
        expected: later ? later.expected : after,
        // Something else wrote between two changes of the agent, and that would get lost.
        broken: !!later && (later.broken || (later.before && sha256(later.before)) !== after),
      })
    }
    const changed: string[] = []
    const todo: { full: string; before?: Uint8Array; expected?: string; mode?: number }[] = []
    for (const [full, { path, expected, before, mode, broken }] of files) {
      if (!(await isPlace(full, expected === undefined))) {
        changed.push(path)
        continue
      }
      const now = await current(full)
      if (now === (before ? sha256(before) : undefined)) continue
      if (broken || now !== expected) changed.push(path)
      else todo.push({ full, before, expected, mode })
    }
    if (changed.length) throw Error('Nothing was undone. Changed by you or a command in the meantime: ' + changed.join(', '))
    for (const { full, before, expected, mode } of todo) {
      if (!(await isPlace(full, expected === undefined)) || (await current(full)) !== expected)
        throw Error('Restore stopped because a file changed during undo. Check the working tree.')
      if (before) await replace(full, before, mode)
      else await rm(full)
    }
    this.all = this.all.slice(0, from)
    return {
      paths: [...files.values()].map(({ path }) => path),
      commands: undone.reduce((sum, { commands }) => sum + commands, 0),
    }
  }

  private trim() {
    const size = () => this.all.flatMap(({ changes }) => changes).reduce((sum, { before }) => sum + (before?.length ?? 0), 0)
    // A checkpoint is dropped as a whole, or undoing it would leave a mixture.
    while (this.all.length > 1 && size() > this.maxBytes) this.all.shift()
  }
}

/** Whether the directory is where it was, and no link leads elsewhere. `missing`: it may be gone, and then its nearest parent counts. */
async function isPlace(full: string, missing: boolean): Promise<boolean> {
  for (let parent = dirname(full); ; parent = dirname(parent)) {
    try {
      return (await realpath(parent)) === parent && (await lstat(parent)).isDirectory()
    } catch (error) {
      // Also a link that leads nowhere has no real path.
      const gone = await lstat(parent).then(
        () => false,
        () => true,
      )
      if (!missing || !gone || (error as NodeJS.ErrnoException).code !== 'ENOENT') return false
    }
  }
}

async function current(full: string): Promise<string | undefined> {
  try {
    // A link is not what the agent has written.
    return (await lstat(full)).isFile() ? sha256(await readFile(full)) : 'not a file'
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined
    throw error
  }
}
/** Whoever reads the file sees the one or the other content, never a part. */
async function replace(full: string, content: Uint8Array, deletedMode = 0o644) {
  const temp = join(dirname(full), '.' + randomUUID() + '.tmp')
  try {
    await mkdir(dirname(full), { recursive: true })
    const { mode } = await lstat(full).catch(() => ({ mode: deletedMode }))
    await writeFile(temp, content, { flag: 'wx', mode: mode & 0o777 })
    await rename(temp, full)
  } catch (error) {
    await rm(temp, { force: true })
    throw error
  }
}
