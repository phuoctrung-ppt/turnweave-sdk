import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const LOCKFILES = { 'pnpm-lock.yaml': 'pnpm', 'yarn.lock': 'yarn', 'bun.lockb': 'bun', 'bun.lock': 'bun' }

/**
 * The command that checks the project in this directory: the type check and the tests of its package.json, or the tests of a Cargo or Go
 * project. Undefined when none is found.
 */
export function detectCheckCommand(root: string): string | undefined {
  const has = (file: string) => existsSync(join(root, file))
  const scripts = scriptsOf(root)
  const runner = Object.entries(LOCKFILES).find(([file]) => has(file))?.[1] ?? 'npm'
  const found = [
    ...(scripts.typecheck?.trim() ? [`${runner} run typecheck`] : []),
    // `npm init` writes a test script that always fails. And `bun test` would not run the script.
    ...(scripts.test?.trim() && !scripts.test.includes('no test specified') ? [`${runner} ${runner === 'bun' ? 'run ' : ''}test`] : []),
  ]
  if (found.length) return found.join(' && ')
  if (has('Cargo.toml')) return 'cargo test'
  return has('go.mod') ? 'go test ./...' : undefined
}

function scriptsOf(root: string): Record<string, string | undefined> {
  try {
    const { scripts } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    return Object.fromEntries(Object.entries(scripts ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
  } catch {
    return {}
  }
}
