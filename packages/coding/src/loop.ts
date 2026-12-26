import { join, resolve } from 'node:path'
import type { Evidence, Loop } from '@turnweave/gateway'
import { LOOP as MSG } from './messages/loop.ts'
import { isCheckCommand } from './policy/checks.ts'
import { codingAgent, type CodingAgentOptions } from './profile.ts'
import { detectCheckCommand } from './project-checks.ts'
import { workspaceVersion, type VersionCache } from './tools/version.ts'

/** `mode`, `permissions`, `tools` and `extensionNames`: the same as for `codingAgent`. They decide whether a failed check may run again by itself. */
export interface CodingLoopOptions<C> extends Pick<CodingAgentOptions<C>, 'mode' | 'permissions' | 'tools' | 'extensionNames'> {
  /** The same directory as for the tools. */
  workspaceRoot: string | ((context: C) => string)
  /**
   * The command that checks the project, such as `npm test`. After a change of code it, or another check, has to pass before the user sees
   * the answer. When the model forgets it, the gateway asks for this command by itself, through `authorize` like any other. `false`: no check is
   * needed, also for an agent without `run_command`. Unset or undefined: found by `detectCheckCommand`, and nothing is needed when it finds none.
   */
  check?: string | false | ((context: C) => string | false | undefined)
  /** Lets the model look at a change of code once more after the verification, which costs another request. Default: false. */
  review?: boolean
  /**
   * Runs a failed check again after the next change, before the model is asked. Only when `mode` or `permissions` allow the command without a
   * question, it took at most 30 seconds, and it does not rewrite files itself. Default: true.
   */
  recheck?: boolean
}

/** They end without a run when the shell cannot find or start the program. */
const NOT_RUN = [126, 127]
/** Snapshots and automatic fixes: the user has not asked for them after each change. */
const REWRITES = /\s["']?(?:-u|--update\S*|--fix\S*|--write)["']?(?=\s|$)/
const DOCUMENT = /\.(md|mdx|markdown|txt|rst|adoc)$/i

/**
 * The option `loop` of the gateway for the tools of this package: commands that test the project count as checks, what changed a file is told
 * from what only looked, and changed code has to pass a check. Spread it to replace a part.
 */
export function codingLoop<C = undefined>({ workspaceRoot, check, review = false, recheck = true, ...rights }: CodingLoopOptions<C>): Loop<C> {
  const fixed = typeof workspaceRoot === 'string' ? resolve(workspaceRoot) : undefined
  const rootOf = (context: C) => fixed ?? resolve((workspaceRoot as (context: C) => string)(context))
  const checkOf = (context: C) => {
    const command = typeof check === 'function' ? check(context) : check
    if (command === false || process.platform === 'win32') return undefined
    return command?.trim() || detectCheckCommand(rootOf(context))
  }
  // It has nobody to ask, so that it allows only what needs no question.
  const policy = codingAgent<C>({ ...rights, workspaceRoot, skills: [], projectInstructions: false })
  const runner = policy.tools.find(({ name }) => name === 'run_command')
  // Only saves reading files again. Without it everything works the same.
  const versions = new Map<string, VersionCache>()
  /** Workspaces in which nobody can see what a command has changed. */
  const unseen = new Set<string>()

  return {
    kinds: [{ name: 'implementation', description: MSG.implementation, work: 'change' }],
    guidance: { executing: MSG.executing, verifying: MSG.verifying },

    requirements(_contract, { evidence }, context) {
      const code = evidence.some(item => item.kind === 'change' && !changesDocument(item))
      return { check: code && checkOf(context) !== undefined, review: code && review }
    },

    evidence({ name, arguments: input }, { data, isError }, context) {
      // They refuse before they write. What was written anyway shows in the version.
      if (name === 'edit_file' || name === 'write_file') return { kind: isError ? 'nothing' : 'change' }
      const { command, exitCode, timedOut } = (data ?? {}) as { command?: string; exitCode?: number | null; timedOut?: boolean }
      if (name !== 'run_command' || typeof command !== 'string') return undefined
      const root = rootOf(context)
      const cwd = typeof input.cwd === 'string' ? input.cwd : '.'
      const ended = typeof exitCode === 'number' && !timedOut
      if (isCheckCommand(command, join(root, cwd)) || command.trim() === checkOf(context)) {
        if (!ended || NOT_RUN.includes(exitCode)) return { kind: 'nothing' }
        return { kind: 'check', name: command.trim() + (cwd === '.' ? '' : ` (in ${cwd})`), passed: exitCode === 0 }
      }
      if (unseen.has(root)) return { kind: 'change' }
      return { kind: ended ? 'observation' : 'nothing' }
    },

    missingCheck(_facts, context) {
      const command = checkOf(context)
      return command === undefined ? undefined : { name: 'run_command', arguments: { command, timeout_seconds: 600 } }
    },

    async recheck(call, context, signal) {
      if (!recheck || call.name !== 'run_command' || !runner || REWRITES.test(String(call.arguments.command))) return false
      return (await policy.authorize(call, runner, context, signal)) === 'allow'
    },

    async sourceVersion(context, signal) {
      const root = rootOf(context)
      const cache = versions.get(root) ?? new Map()
      versions.set(root, cache)
      const version = await workspaceVersion(root, cache, signal).catch(() => undefined)
      signal.throwIfAborted()
      if (version === undefined) unseen.add(root)
      else unseen.delete(root)
      return version ?? 'unknown'
    },
  }
}

/** The input is only the beginning of the arguments. When the path is not in it, the change counts as one of code. */
function changesDocument({ tool, input }: Evidence): boolean {
  if (tool !== 'edit_file' && tool !== 'write_file') return false
  const [, path] = /(?<!\\)"path":"((?:[^"\\]|\\.)*)"/.exec(input) ?? []
  return path !== undefined && DOCUMENT.test(path)
}
