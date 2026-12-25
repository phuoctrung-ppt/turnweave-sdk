import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { realpath, open } from 'node:fs/promises'
import { constants } from 'node:fs'
import { join, relative } from 'node:path'
import { sha256, type Written } from './checkpoints.js'
const git = promisify(execFile)
const limit = 1024 * 1024
async function read(root: string, path: string) {
  const full = join(root, path)
  if (relative(root, full) !== path || (await realpath(full)) !== full) return
  const file = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > limit || stat.nlink !== 1) return
    const bytes = Buffer.alloc(stat.size)
    if ((await file.read(bytes)).bytesRead === stat.size) return bytes
  } finally {
    await file.close()
  }
}
// Bounded best effort. Only existing tracked files, never untracked files or links.
export async function captureShell(root: string, allowed: (path: string) => Promise<boolean>, signal: AbortSignal) {
  const base = await realpath(root)
  const { stdout } = await git('git', ['ls-files', '-z', '--', '.'], {
    cwd: base,
    signal,
    timeout: 1500,
    maxBuffer: 512000,
  })
  const files = new Map<string, Buffer>()
  let left = 8 * limit
  for (const path of stdout.split('\0').slice(0, 256)) {
    signal.throwIfAborted()
    if (!path || !left || !(await allowed(path))) continue
    const bytes = await read(base, path).catch(() => undefined)
    if (bytes && bytes.length <= left) {
      files.set(path, bytes)
      left -= bytes.length
    }
  }
  return async (record: (change: Written) => void) => {
    for (const [path, before] of files) {
      const bytes = await read(base, path).catch(() => undefined)
      if (bytes && !bytes.equals(before)) await record({ source: 'shell', path, full: join(base, path), before, after: sha256(bytes) })
    }
  }
}
