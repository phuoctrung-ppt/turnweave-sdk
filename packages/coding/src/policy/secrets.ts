import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { isSecretFile } from '../workspace/workspace-paths.js'

const SECRET_NAME = /key|token|secret|passw|passphrase|credential|cookie|auth|_(pass|pwd|dsn)$/i
const URL_WITH_PASSWORD = /:\/\/[^/\s:@]*:[^/\s@]+@/

/** An environment for programs that a model starts. */
export function withoutSecrets(env: Readonly<Record<string, string | undefined>>): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(env).filter(([name, value]) => !SECRET_NAME.test(name) && !URL_WITH_PASSWORD.test(value ?? '')))
}

/** The values of the .env files where a command runs, which programs read on their own and may print. */
export async function valuesOfEnvFiles(...directories: string[]): Promise<string[]> {
  const values: string[] = []
  for (const directory of new Set(directories)) {
    const names = await readdir(directory).catch(() => [])
    for (const name of names.filter(name => /^\.env/i.test(name) && isSecretFile(name))) {
      const text = await readFile(join(directory, name), 'utf8').catch(() => '')
      for (const [, value] of text.matchAll(/^\s*(?:export\s+)?[\w.-]+\s*=\s*(.*?)\s*$/gm)) values.push(value.replace(/^(["'`])(.*)\1.*$/, '$2').replace(/\s+#.*$/, ''))
    }
  }
  return values
}

/** Short values and plain words, such as 3000 or development, stand in every output and give nothing away. */
export function redact(output: string, secrets: readonly string[]): string {
  return secrets.filter(value => value.length >= 8 && !/^([a-z]+|\d+)$/.test(value))
    .sort((a, b) => b.length - a.length)
    .reduce((text, value) => text.replaceAll(value, '[secret]'), output)
}
