import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { ConfigError, type Tool, type ToolCall, type Verdict } from '@turnweave/gateway'
import { openWorkspace, toolMaker } from './define.js'
import { checkCommand } from './guard.js'
import { CONFIG, MESSAGES as MSG } from './messages.js'
import type { WorkspaceOptions } from './options.js'
import { runShell } from './process.js'
import { ToolFailure, isSecret, type Workspace } from './workspace.js'

export interface CommandRequest {
  /** For `/bin/sh -c`. The text comes from the model, so escape it for where you show it. */
  command: string
  /** Where it starts, relative to the workspace. `.` for the root. */
  cwd: string
  timeoutMs: number
  /**
   * Set when the command can destroy work, reach other machines, or cannot be checked. Never approve such a one without asking the user.
   * It is a help against mistakes, and misses what a command hides.
   */
  danger?: string
}

export interface CommandToolsOptions<C> extends WorkspaceOptions<C> {
  /**
   * Shows the command to the user and returns `true` only when they approve it, or `{ deny }` with a reason for the model. The signal aborts
   * when the turn is cancelled. Commands that name files with secrets or ask for root are refused before.
   */
  approve(request: CommandRequest, context: C, signal: AbortSignal): Answer | Promise<Answer>
  /** Added to the environment of the commands, which has that of this process without what looks like a secret. */
  env?: Readonly<Record<string, string>>
  /** Values that must not reach the model, such as an API key. They are taken out of the output, like the values in the .env files of the workspace. */
  secrets?: readonly string[]
  /** Longest output. Keep it below `limits.maxToolOutputBytes` of the gateway. Default: 30000. */
  maxOutputBytes?: number
}

type Answer = boolean | { deny: string }

export interface CommandTools<C> {
  /** `run_command`. */
  tools: Tool<C>[]
  /** For `authorize` of the gateway: asks `approve` about every command, lets tools with the effect `read` run, and refuses other tools that write. */
  authorize(call: ToolCall, tool: Readonly<Tool<C>>, context: C, signal: AbortSignal): Promise<Verdict>
}

const DEFAULT_SECONDS = 120
const MAX_SECONDS = 600
const NOTE_BYTES = 300

const SECRET_NAME = /key|token|secret|passw|passphrase|credential|cookie|auth|_(pass|pwd|dsn)$/i
const URL_WITH_PASSWORD = /:\/\/[^/\s:@]*:[^/\s@]+@/

/** Commands do not wait for a terminal that is not there, and leave out colors. */
const QUIET = { NO_COLOR: '1', TERM: 'dumb', PAGER: 'cat', GIT_PAGER: 'cat', GIT_TERMINAL_PROMPT: '0' }

export function withoutSecrets(env: Readonly<Record<string, string | undefined>>): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(env).filter(([name, value]) => !SECRET_NAME.test(name) && !URL_WITH_PASSWORD.test(value ?? '')))
}

/**
 * A tool that runs shell commands. This is no sandbox: a command can do whatever the user of this process can, also outside the workspace,
 * and a program that it starts can read files that the other tools keep closed. On Linux it cannot get more rights, such as with sudo.
 */
export function commandTools<C = unknown>({ workspaceRoot, allowSecretFiles = false, approve, env = {}, secrets = [], maxOutputBytes = 30_000 }: CommandToolsOptions<C>): CommandTools<C> {
  if (process.platform === 'win32') throw new ConfigError(CONFIG.noShell)
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1_000) throw new ConfigError(CONFIG.outputBytes(1_000))
  const open = openWorkspace<C>({ workspaceRoot, allowSecretFiles })

  const run = toolMaker<C, 'write'>('write', open)('run_command', MSG.commandDescription, {
    command: { type: 'string', pattern: '\\S', description: MSG.command },
    cwd: { type: 'string', description: MSG.cwd },
    timeout_seconds: { type: 'integer', minimum: 1, maximum: MAX_SECONDS, description: MSG.timeoutSeconds(DEFAULT_SECONDS, MAX_SECONDS) },
  }, ['command'], async (input, workspace, signal) => {
    const { command, cwd, timeoutMs } = await request(input, workspace)
    const { full } = await workspace.locate(cwd)
    const { exitCode, timedOut, output: raw } = await runShell(command, {
      cwd: full, timeoutMs, signal, maxBytes: maxOutputBytes - NOTE_BYTES, env: { ...withoutSecrets(process.env), ...QUIET, ...env },
    })
    const output = redact(raw, [...secrets, ...allowSecretFiles ? [] : await valuesOfEnvFiles(workspace.root, full)])
    const status = timedOut ? MSG.commandTimedOut(timeoutMs / 1000) : exitCode === null ? MSG.commandKilled : MSG.exitCode(exitCode)
    return { content: `${status}\n${output.trim() || MSG.noOutput}`, data: { command, exitCode, timedOut }, ...((timedOut || exitCode !== 0) && { isError: true }) }
  })

  return {
    tools: [run],
    async authorize({ name, arguments: input }, { effect }, context, signal) {
      if (name !== run.name) return effect === 'read' ? 'allow' : { deny: MSG.needsUser }
      let asked: CommandRequest
      try { asked = await request(input, await open(context)) } catch (error) {
        if (error instanceof ToolFailure) return { deny: error.message }
        throw error
      }
      const answer = await approve(asked, context, signal)
      if (answer === true) return 'allow'
      return { deny: answer && typeof answer.deny === 'string' ? answer.deny : MSG.commandRefused }
    },
  }
}

async function request({ command, cwd = '.', timeout_seconds: seconds = DEFAULT_SECONDS }: Record<string, any>, workspace: Workspace): Promise<CommandRequest> {
  if (command.includes('\0')) throw new ToolFailure(MSG.commandNul)
  const { full, path } = await workspace.locate(cwd)
  if (!(await stat(full)).isDirectory()) throw new ToolFailure(MSG.notADirectory(cwd))
  const { forbidden, dangerous } = checkCommand(command, workspace.root, full, !workspace.hides('.env'))
  if (forbidden) throw new ToolFailure(MSG.notRun(forbidden))
  return { command, cwd: path || '.', timeoutMs: seconds * 1000, ...(dangerous && { danger: dangerous }) }
}

/** The values of the .env files where a command runs, which programs read on their own and may print. */
async function valuesOfEnvFiles(...directories: string[]): Promise<string[]> {
  const values: string[] = []
  for (const directory of new Set(directories)) {
    const names = await readdir(directory).catch(() => [])
    for (const name of names.filter(name => /^\.env/i.test(name) && isSecret(name))) {
      const text = await readFile(join(directory, name), 'utf8').catch(() => '')
      for (const [, value] of text.matchAll(/^\s*(?:export\s+)?[\w.-]+\s*=\s*(.*?)\s*$/gm)) values.push(value.replace(/^(["'`])(.*)\1.*$/, '$2').replace(/\s+#.*$/, ''))
    }
  }
  return values
}

/** Short values and plain words, such as 3000 or development, stand in every output and give nothing away. */
function redact(output: string, secrets: readonly string[]): string {
  return secrets.filter(value => value.length >= 8 && !/^([a-z]+|\d+)$/.test(value))
    .sort((a, b) => b.length - a.length)
    .reduce((text, value) => text.replaceAll(value, '[secret]'), output)
}
