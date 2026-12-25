import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const LOCKFILES: Array<[string, string]> = [['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn'], ['bun.lockb', 'bun'], ['bun.lock', 'bun']]

/**
 * The project's own checks as one command the completion gate accepts, read
 * from package.json when the runtime runs them: the typecheck and test scripts
 * that exist, joined by `&&`. Build is left out: it is slow and rarely the
 * first thing a change breaks. Returns undefined when neither script exists.
 */
export function detectCheckCommand(root: string): string | undefined {
  let scripts: Record<string, unknown>
  try {
    const parsed = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    scripts = parsed && typeof parsed.scripts === 'object' && parsed.scripts ? parsed.scripts : {}
  } catch {
    return undefined
  }
  const pm = LOCKFILES.find(([file]) => existsSync(join(root, file)))?.[1] ?? 'npm'
  const has = (name: string) => typeof scripts[name] === 'string' && (scripts[name] as string).trim() !== ''
  const parts: string[] = []
  if (has('typecheck')) parts.push(`${pm} run typecheck`)
  // `npm init` writes a test script that always fails.
  if (has('test') && !/no test specified/.test(scripts.test as string)) parts.push(`${pm} test`)
  return parts.length ? parts.join(' && ') : undefined
}
