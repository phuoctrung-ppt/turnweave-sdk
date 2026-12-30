import { randomUUID } from 'node:crypto'
import { chmod, mkdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { hash, readText, shortHash } from './define.ts'
import { MESSAGES as MSG } from '../messages/tools.ts'
import { ToolFailure } from '../workspace/workspace-paths.ts'
import type { Plan } from './edit-plan.ts'

export async function write({ full, path, created, added, removed, after, sha256: before }: Plan, signal: AbortSignal) {
  signal.throwIfAborted()
  if (created) {
    await mkdir(dirname(full), { recursive: true }).catch(() => {
      throw new ToolFailure(MSG.notWritten(path))
    })
    // `wx` fails when the file has appeared in the meantime.
    await writeFile(full, after, { flag: 'wx' }).catch((error: NodeJS.ErrnoException) => {
      throw new ToolFailure(error.code === 'EEXIST' ? MSG.exists(path) : MSG.notWritten(path))
    })
  } else {
    // Whoever reads the file sees the old or the new content, never a part.
    const temporary = join(dirname(full), `.${randomUUID()}.tmp`)
    try {
      const { mode } = await stat(full)
      await writeFile(temporary, after, { flag: 'wx', mode: 0o600 })
      await chmod(temporary, mode & 0o777)
      if (hash(await readText(full, path)) !== before) throw new ToolFailure(MSG.changedSince(path))
      signal.throwIfAborted()
      await rename(temporary, full)
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {})
      if (error instanceof ToolFailure || signal.aborted) throw error
      throw new ToolFailure(MSG.notWritten(path))
    }
  }
  const sha256 = hash(after)
  return { content: MSG.written(path, created, added, removed, shortHash(sha256)), data: { path, created, added, removed, sha256 } }
}
