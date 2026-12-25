import { stat } from 'node:fs/promises'
import { ConfigError, type Tool, type ToolCall, type Verdict } from '@turnweave/gateway'
import { openWorkspace, toolMaker } from './define.js'
import { CONFIG, MESSAGES as MSG } from './messages.js'
import type { WorkspaceOptions } from './options.js'
import { runShell } from './process.js'
import { ToolFailure, type Workspace } from './workspace.js'

export interface CommandRequest {
  /** For `/bin/sh -c`. The text comes from the model, so escape it for where you show it. */
  command: string
  /** Where it starts, relative to the workspace. `.` for the root. */
  cwd: string
  timeoutMs: number
}

export interface CommandToolsOptions<C> extends Pick<WorkspaceOptions<C>, 'workspaceRoot'> {
  /** Shows the command to the user and returns `true` only when they approve it. The signal aborts when the turn is cancelled. */
  approve(request: CommandRequest, context: C, signal: AbortSignal): boolean | Promise<boolean>
  /** Added to the environment of the commands, which has that of this process without what looks like a secret. */
  env?: Readonly<Record<string, string>>
  /** Longest output. Keep it below `limits.maxToolOutputBytes` of the gateway. Default: 30000. */
  maxOutputBytes?: number
}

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
 * A tool that runs shell commands. This is no sandbox: a command can do whatever the user of this process can, also outside the workspace
 * and with files that the other tools keep closed.
 */
export function commandTools<C = unknown>({ workspaceRoot, approve, env = {}, maxOutputBytes = 30_000 }: CommandToolsOptions<C>): CommandTools<C> {
  if (process.platform === 'win32') throw new ConfigError(CONFIG.noShell)
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1_000) throw new ConfigError(CONFIG.outputBytes(1_000))
  const open = openWorkspace<C>({ workspaceRoot })

  const run = toolMaker<C, 'write'>('write', open)('run_command', MSG.commandDescription, {
    command: { type: 'string', pattern: '\\S', description: MSG.command },
    cwd: { type: 'string', description: MSG.cwd },
    timeout_seconds: { type: 'integer', minimum: 1, maximum: MAX_SECONDS, description: MSG.timeoutSeconds(DEFAULT_SECONDS, MAX_SECONDS) },
  }, ['command'], async (input, workspace, signal) => {
    const { command, cwd, timeoutMs } = await request(input, workspace)
    const { full } = await workspace.locate(cwd)
    const { exitCode, timedOut, output } = await runShell(command, {
      cwd: full, timeoutMs, signal, maxBytes: maxOutputBytes - NOTE_BYTES, env: { ...withoutSecrets(process.env), ...QUIET, ...env },
    })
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
      return await approve(asked, context, signal) === true ? 'allow' : { deny: MSG.commandRefused }
    },
  }
}

async function request({ command, cwd = '.', timeout_seconds: seconds = DEFAULT_SECONDS }: Record<string, any>, workspace: Workspace): Promise<CommandRequest> {
  if (command.includes('\0')) throw new ToolFailure(MSG.commandNul)
  const { full, path } = await workspace.locate(cwd)
  if (!(await stat(full)).isDirectory()) throw new ToolFailure(MSG.notADirectory(cwd))
  return { command, cwd: path || '.', timeoutMs: seconds * 1000 }
}
