import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { MADE_AGAIN } from '../workspace/generated.ts'
import { Workspace } from '../workspace/workspace-paths.ts'
import { ripgrep } from './ripgrep.ts'

const MAX_FILES = 20_000
/** Larger files are told apart by size and time. */
const MAX_BYTES = 1024 * 1024
const AT_ONCE = 32

/** What each file held when it was last read, so that only files with a new time are read again. */
export type VersionCache = Map<string, { stamp: string; hash: string }>

/**
 * A hash of the names and contents of the files in a workspace, without ignored ones and output of tools. The same content gives the same
 * hash in every process. Undefined when there are too many files, or when they cannot be listed.
 */
export async function workspaceVersion(root: string, cache: VersionCache, signal: AbortSignal): Promise<string | undefined> {
  const workspace = await Workspace.open(root, true)
  const { lines, complete } = await ripgrep(['--files'], { full: workspace.root, path: '' }, workspace, signal)
  const files = lines
    .filter(
      path =>
        !path.endsWith('.tsbuildinfo') &&
        !path
          .split('/')
          .slice(0, -1)
          .some(part => MADE_AGAIN.has(part)),
    )
    .sort()
  if (!complete || files.length > MAX_FILES) return undefined
  const known = new Set(files)
  for (const path of cache.keys()) if (!known.has(path)) cache.delete(path)

  const hashes: string[] = []
  let next = 0
  const work = async () => {
    while (next < files.length) {
      signal.throwIfAborted()
      const index = next++
      hashes[index] = await fileHash(join(workspace.root, files[index]), files[index], cache)
    }
  }
  await Promise.all(Array.from({ length: AT_ONCE }, work))
  const total = createHash('sha256')
  for (const [index, path] of files.entries()) total.update(`${path}\0${hashes[index]}\0`)
  return total.digest('base64url')
}

async function fileHash(full: string, path: string, cache: VersionCache): Promise<string> {
  try {
    const { size, mtimeMs, ctimeMs, ino } = await stat(full)
    if (size > MAX_BYTES) return `${size}:${mtimeMs}`
    const stamp = `${size}:${mtimeMs}:${ctimeMs}:${ino}`
    const known = cache.get(path)
    if (known?.stamp === stamp) return known.hash
    const hash = createHash('sha256')
      .update(await readFile(full))
      .digest('base64url')
    cache.set(path, { stamp, hash })
    return hash
  } catch {
    // Gone since it was listed, or closed to this user.
    return ''
  }
}
