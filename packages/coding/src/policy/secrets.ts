import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { isSecretFile } from '../workspace/workspace-paths.ts'

const SECRET_NAME = /key|token|secret|passw|passphrase|credential|cookie|auth|_(pass|pwd|dsn)$/i
const URL_WITH_PASSWORD = /:\/\/[^/\s:@]*:[^/\s@]+@/

/** An environment for programs that a model starts. */
export function withoutSecrets(env: Readonly<Record<string, string | undefined>>): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(env).filter(([name, value]) => !SECRET_NAME.test(name) && !URL_WITH_PASSWORD.test(value ?? '')))
}

/** Large, and written by tools. Whoever installs a package with a secret in it has another problem. */
const SKIPPED = new Set(['node_modules', '.git', '.venv', 'venv', '__pycache__'])
const MAX_ENTRIES = 20_000
const MAX_BYTES = 64 * 1024

/**
 * What the files with secrets below these directories hold. A command such as `grep -r` or `git show` prints it without naming the file. Looks
 * at the nearest directories first and gives up after `MAX_ENTRIES`, so that a huge workspace does not stop the command.
 */
export async function valuesOfSecretFiles(...directories: string[]): Promise<string[]> {
  const values: string[] = []
  const queue = [...new Set(directories)]
  const seen = new Set(queue)
  let entries = 0
  for (let at = 0; at < queue.length && entries < MAX_ENTRIES; at++) {
    const directory = queue[at]
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      entries++
      const full = join(directory, entry.name)
      if (entry.isDirectory()) {
        if (!SKIPPED.has(entry.name) && !seen.has(full)) {
          seen.add(full)
          queue.push(full)
        }
      } else if (isSecretFile(entry.name)) values.push(...(await secretsIn(full, entry.name)))
    }
  }
  return values
}

async function secretsIn(full: string, name: string): Promise<string[]> {
  const info = await stat(full).catch(() => undefined)
  if (!info?.isFile() || info.size > MAX_BYTES) return []
  const text = await readFile(full, 'utf8').catch(() => '')
  if (text.includes('\0')) return []
  if (/^\.env/i.test(name)) {
    return [...text.matchAll(/^\s*(?:export\s+)?[\w.-]+\s*=\s*(.*?)\s*$/gm)].map(([, value]) =>
      value.replace(/^(["'`])(.*)\1.*$/, '$2').replace(/\s+#.*$/, ''),
    )
  }
  // The lines of a key, or the token next to the address in files such as .npmrc.
  return text
    .split(/[\s=:@/"']+/)
    .filter(piece => piece.length >= 12 && /\d/.test(piece))
    .concat(text.split(/\s+/).filter(line => /^[\w+/=]{16,}$/.test(line)))
}

/** Short values and plain words, such as 3000 or development, stand in every output and give nothing away. */
export function redact(output: string, secrets: readonly string[]): string {
  return secrets
    .filter(value => value.length >= 8 && !/^([a-z]+|\d+)$/.test(value))
    .sort((a, b) => b.length - a.length)
    .reduce((text, value) => text.replaceAll(value, '[secret]'), output)
}
