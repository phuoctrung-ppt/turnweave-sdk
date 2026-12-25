import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { relative, resolve } from 'node:path'
import { atomicWrite } from './atomic-write.js'
import type { Checkpoint } from './checkpoints.js'
const digest = (raw: string) => createHash('sha256').update(raw).digest('hex')

export class CheckpointFile {
  constructor(
    readonly base: string,
    readonly file: string,
  ) {}
  async read() {
    const { file, base } = this
    const raw = await readFile(file, 'utf8').catch((error) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (raw === undefined) return { revision: undefined, entries: [] as Checkpoint[] }

    const data = JSON.parse(raw)
    if (data.version !== 1 || data.root !== base || !Array.isArray(data.entries))
      throw Error('Invalid checkpoint history')
    const entries: Checkpoint[] = data.entries.map((entry: Checkpoint) => {
      if (
        typeof entry.id !== 'string' ||
        typeof entry.title !== 'string' ||
        typeof entry.at !== 'string' ||
        !Number.isSafeInteger(entry.commands)
      )
        throw Error('Invalid checkpoint')
      return {
        ...entry,
        changes: entry.changes.map(({ path, after, source, before, mode }) => {
          const full = resolve(base, path)
          if (
            !path ||
            relative(base, full) !== path ||
            path.split(/[\\/]/).includes('..') ||
            // Something was there, or is there now.
            (after === undefined ? before === undefined : !/^[a-f0-9]{64}$/.test(after)) ||
            (mode !== undefined && !(Number.isInteger(mode) && mode >= 0 && mode <= 0o777)) ||
            (source !== undefined && source !== 'shell' && source !== 'tool') ||
            (before !== undefined && typeof before !== 'string')
          )
            throw Error('Invalid checkpoint change')
          return {
            full,
            path,
            source,
            after,
            mode,
            before: before === undefined ? undefined : Buffer.from(before, 'base64'),
          }
        }),
      }
    })

    return { entries, revision: digest(raw) }
  }
  async write(all: Checkpoint[]) {
    const { file, base } = this
    const entries = all
      .filter((e) => e.commands || e.changes.length)
      .map((e) => ({
        ...e,
        changes: e.changes.map(({ path, source, after, before, mode }) => ({
          path,
          source,
          after,
          mode,
          before: before && Buffer.from(before).toString('base64'),
        })),
      }))

    const raw = JSON.stringify({ version: 1, root: base, entries })
    await atomicWrite(file, raw)
    return digest(raw)
  }
}
