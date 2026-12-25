import lockfile from 'proper-lockfile'
import { mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'

/** Serialize cooperating writers even before the first atomic rename. */
export async function withFileLock<T>(file: string, work: () => Promise<T>): Promise<T> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const release = await lockfile.lock(file, {
    realpath: false,
    retries: { retries: 24, minTimeout: 10, maxTimeout: 200, randomize: true },
  })
  try {
    return await work()
  } finally {
    await release()
  }
}
