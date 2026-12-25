import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { lstat, realpath, open } from 'node:fs/promises'
import { constants } from 'node:fs'
import { join, relative } from 'node:path'
import { sha256, type Written } from './checkpoints.ts'

const run = promisify(execFile)
const MAX_FILES = 2000
const MAX_FILE_BYTES = 1024 * 1024
const MAX_BYTES = 32 * MAX_FILE_BYTES

async function read(root: string, path: string) {
  const full = join(root, path)
  if (relative(root, full) !== path || (await realpath(full)) !== full) return
  const file = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES || stat.nlink !== 1) return
    const bytes = Buffer.alloc(stat.size)
    if ((await file.read(bytes)).bytesRead === stat.size) return { bytes, mode: stat.mode & 0o777 }
  } finally {
    await file.close()
  }
}

const isGone = (full: string) =>
  lstat(full).then(
    () => false,
    ({ code }) => code === 'ENOENT' || code === 'ENOTDIR',
  )

/**
 * Remembers the files that a command may change or delete, and returns what reports them afterwards. Bounded best effort: only in a Git
 * repository, without ignored files and links. What is not in Git yet comes first, because nothing else could bring it back.
 */
export async function captureShell(root: string, allowed: (path: string) => Promise<boolean>, signal: AbortSignal) {
  const base = await realpath(root)
  const list = async (...args: string[]) => {
    const { stdout } = await run('git', ['ls-files', '-z', ...args, '--', '.'], { cwd: base, signal, timeout: 1500, maxBuffer: 32 * 1024 * 1024 })
    return stdout.split('\0').filter(Boolean)
  }
  const [unsaved, tracked] = await Promise.all([list('--modified', '--others', '--exclude-standard'), list()])
  const files = new Map<string, { bytes: Buffer; mode: number }>()
  let left = MAX_BYTES
  for (const path of [...new Set([...unsaved, ...tracked])].slice(0, MAX_FILES)) {
    signal.throwIfAborted()
    if (!left) break
    if (!(await allowed(path))) continue
    const file = await read(base, path).catch(() => undefined)
    if (file && file.bytes.length <= left) {
      files.set(path, file)
      left -= file.bytes.length
    }
  }
  return async (record: (...changes: Written[]) => unknown) => {
    const changes: Written[] = []
    for (const [path, { bytes: before, mode }] of files) {
      const full = join(base, path)
      const now = await read(base, path).catch(() => undefined)
      if (now ? !now.bytes.equals(before) : await isGone(full)) {
        changes.push({ source: 'shell', path, full, before, ...(now ? { after: sha256(now.bytes) } : { mode }) })
      }
    }
    if (changes.length) await record(...changes)
  }
}
