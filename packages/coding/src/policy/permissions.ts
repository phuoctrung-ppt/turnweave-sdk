import { minimatch } from 'minimatch'
import { ConfigError } from '@turnweave/gateway'
import { RULE_CONFIG } from '../messages/config.ts'
import { RULES as MSG } from '../messages/policy.ts'
import { commandsIn } from './guards.ts'

/**
 * Rules are `tool` or `tool:pattern`, as in Keelson. `*` stands for every tool of this package.
 * - `run_command:npm test` is that command. `run_command:git log *` also takes any arguments.
 * - `edit_file:src/**` and the like compare the path of the call, relative to the workspace.
 */
export interface PermissionRules {
  /** Runs without asking. Never covers a dangerous command, or one that is put together from several. */
  allow?: readonly string[]
  /** Never runs, whoever would approve it. Checked first, in every mode, and also for reading. */
  deny?: readonly string[]
}

/** What a call works on. All paths name the same file: as it was asked for, and after links. */
export type Subject = { command: string } | { paths: string[] }

interface Rule {
  tool: string
  pattern?: string
  source: string
}
export interface ParsedRules {
  allow: Rule[]
  deny: Rule[]
}

/** A rule that names no tool is an error, because a typing mistake would open what it should close. `own`: tools of the host. */
export function parseRules({ allow = [], deny = [] }: PermissionRules, builtin: readonly string[], own: readonly string[]): ParsedRules {
  const parse = (source: string): Rule => {
    if (typeof source !== 'string') throw new ConfigError(RULE_CONFIG.notText)
    const at = source.indexOf(':')
    const tool = (at < 0 ? source : source.slice(0, at)).trim()
    const pattern = at < 0 ? undefined : source.slice(at + 1).trim()
    if (tool !== '*' && !builtin.includes(tool)) {
      if (!own.includes(tool)) throw new ConfigError(RULE_CONFIG.unknownTool(source, [...builtin, ...own]))
      if (pattern !== undefined) throw new ConfigError(RULE_CONFIG.noPattern(source))
    }
    if (pattern === '') throw new ConfigError(RULE_CONFIG.emptyPattern(source))
    return { tool, pattern, source }
  }
  return { allow: allow.map(parse), deny: deny.map(parse) }
}

/** Why a rule forbids the call, in words for the model. */
export function denial({ deny }: ParsedRules, tool: string, subject?: Subject): string | undefined {
  for (const { tool: named, pattern, source } of deny) {
    if (named !== tool && !(named === '*' && subject)) continue
    if (pattern === undefined) return MSG.denied(source)
    if (!subject) continue
    if ('command' in subject) {
      const parts = commandsIn(subject.command)
      if (!parts) return MSG.unread(source)
      if ([subject.command, ...parts].some(part => isCommand(pattern, part))) return MSG.denied(source)
      // A directory counts when the pattern covers what is in it. Some file systems ignore case.
    } else if (subject.paths.some(path => [path, `${path}/x`].some(name => minimatch(name, pattern, { dot: true, nocase: true }))))
      return MSG.denied(source)
  }
  return undefined
}

export function allows({ allow }: ParsedRules, tool: string, subject?: Subject): boolean {
  return allow.some(({ tool: named, pattern }) => {
    if (named !== tool && !(named === '*' && subject)) return false
    if (pattern === undefined) return true
    if (!subject) return false
    if ('command' in subject) return !hasShellSyntax(subject.command) && isCommand(pattern, subject.command)
    return subject.paths.every(path => minimatch(path, pattern, { dot: true }))
  })
}

/** Whatever joins commands, redirects, or puts something in that is not seen here. */
const hasShellSyntax = (command: string) => /[;&|<>`$(){}\n\r\\]/.test(command.replace(/'[^']*'/g, "''"))

function isCommand(pattern: string, command: string): boolean {
  const [rule, given] = [pattern, command].map(text => text.trim().replace(/\s+/g, ' '))
  if (rule === '*') return true
  if (!rule.endsWith(' *')) return given === rule
  return given === rule.slice(0, -2) || given.startsWith(rule.slice(0, -1))
}
