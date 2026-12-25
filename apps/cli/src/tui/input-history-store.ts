import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { userConfigDir } from '@turnweave/coding'

const MAX_HISTORY = 200

/**
 * Prompts that look like they carry a credential. They stay in the in-memory
 * history of the current session but are never written to disk.
 */
const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(sk|rk|pk)-[A-Za-z0-9_-]{16,}/,            // OpenAI / Anthropic / Stripe style keys
  /\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/,   // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bglpat-[A-Za-z0-9_-]{20,}/,                 // GitLab
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/,            // Slack
  /\bAKIA[0-9A-Z]{16}\b/,                       // AWS access key id
  /\bAIza[0-9A-Za-z_-]{35}\b/,                  // Google API key
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, // JWT
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}/i,
  /\b[A-Za-z0-9_]*(api[_-]?key|secret|token|passw(or)?d|pwd)[A-Za-z0-9_]*\s*[:=]\s*['"]?[^\s'"]{6,}/i,
  /:\/\/[^/\s:@]+:[^/\s@]+@/,                   // credentials in a URL
]

export function looksSensitive(text: string): boolean {
  return SECRET_PATTERNS.some(pattern => pattern.test(text))
}

function sanitize(items: readonly unknown[]): string[] {
  return items
    .filter((item): item is string => typeof item === 'string' && item.trim() !== '' && !looksSensitive(item))
    .slice(-MAX_HISTORY)
}

export function defaultHistoryPath(): string {
  return join(userConfigDir(), 'history.json')
}

export async function loadInputHistory(filePath = defaultHistoryPath()): Promise<string[]> {
  try {
    const parsed: unknown = JSON.parse(await readFile(filePath, 'utf8'))
    return Array.isArray(parsed) ? sanitize(parsed) : []
  } catch {
    return []
  }
}

// One write at a time per process, so quick successive submits cannot interleave.
let queue: Promise<void> = Promise.resolve()

/**
 * Append one entry to the history file. Re-reads the file first so entries
 * written by another running instance are kept, and replaces it atomically
 * (temp file + rename) so a crash never leaves a truncated file behind.
 */
export function appendInputHistory(entry: string, filePath = defaultHistoryPath()): Promise<void> {
  const run = queue.then(async () => {
    if (entry.trim() === '' || looksSensitive(entry)) return
    const items = await loadInputHistory(filePath)
    if (items.at(-1) !== entry) items.push(entry)
    await writeAtomic(filePath, JSON.stringify(items.slice(-MAX_HISTORY)))
  })
  queue = run.catch(() => undefined)
  return run
}

/** Replace the whole history (sanitized). */
export function saveInputHistory(items: readonly string[], filePath = defaultHistoryPath()): Promise<void> {
  const run = queue.then(() => writeAtomic(filePath, JSON.stringify(sanitize(items))))
  queue = run.catch(() => undefined)
  return run
}

async function writeAtomic(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
  const temp = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, content, { encoding: 'utf8', mode: 0o600 })
    await rename(temp, filePath)
  } catch (error) {
    await rm(temp, { force: true })
    throw error
  }
}
