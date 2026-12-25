import type { ActiveTurn } from './active-turn.js'

/** A check slower than this is not re-run by the runtime; the model decides whether it is worth the wait. */
export const RECHECK_MAX_DURATION_MS = 30_000
/** Time the runtime gives a re-run check before it is stopped. */
export const RECHECK_TIMEOUT_MS = 60_000

/** Tools whose success changes workspace files. */
export const EDIT_TOOLS: ReadonlySet<string> = new Set(['write_file', 'str_replace', 'apply_patch', 'delete_file'])

/** An option that makes a check rewrite files (snapshots, autofixes); whole arguments only, so `--unit` or `./a-u` do not match. */
const REWRITING_OPTION = /^(-u|--update.*|--fix.*|--write)$/

/** Whether any argument, also after `--` in an npm script, asks the check to rewrite files. */
export function rewritesFiles(command: string): boolean {
  return command.split(/\s+/).some(word => REWRITING_OPTION.test(word.replace(/^["']|["']$/g, '')))
}

/**
 * The command to re-run after the model's edits, or undefined: the latest check failed, was
 * quick, ran on an older revision, files were edited since, and the policy runs it unattended.
 */
export function shouldRecheck(input: { lastCheck?: ActiveTurn['lastCheck']; revision: number; edited: boolean; allowed: (command: string) => boolean }): string | undefined {
  const { lastCheck } = input
  if (!lastCheck || lastCheck.passed || lastCheck.durationMs > RECHECK_MAX_DURATION_MS) return undefined
  if (lastCheck.revision === input.revision || !input.edited) return undefined
  if (rewritesFiles(lastCheck.command)) return undefined
  return input.allowed(lastCheck.command) ? lastCheck.command : undefined
}
