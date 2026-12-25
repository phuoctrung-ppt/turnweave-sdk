import { stat } from 'node:fs/promises'
import { ConfigError, type ClientTool, type Tool, type ToolCall, type Verdict } from '@turnweave/gateway'
import { checkOutputBytes, type Answer, type WorkspaceOptions } from '../config/options.ts'
import { CONFIG } from '../messages/config.ts'
import { MESSAGES as MSG } from '../messages/tools.ts'
import { checkCommand } from '../policy/guards.ts'
import { redact, valuesOfSecretFiles, withoutSecrets } from '../policy/secrets.ts'
import { ToolFailure, type Workspace } from '../workspace/workspace-paths.ts'
import { openWorkspace, toolMaker, verdict } from './define.ts'
import { runShell } from './process-manager.ts'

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
  /** Values that must not reach the model, such as an API key. They are taken out of the output, like what .env files and keys anywhere in the workspace hold. */
  secrets?: readonly string[]
  /** Longest output. Keep it below `limits.maxToolOutputBytes` of the gateway. Default: 30000. */
  maxOutputBytes?: number
}

export interface CommandTools<C> {
  /** `run_command`. */
  tools: Tool<C>[]
  /** For `authorize` of the gateway: asks `approve` about every command, lets tools with the effect `read` run, and refuses other tools that write. */
  authorize(call: ToolCall, tool: Readonly<Tool<C> | ClientTool>, context: C, signal: AbortSignal): Promise<Verdict>
}

const DEFAULT_SECONDS = 120
const MAX_SECONDS = 600
const NOTE_BYTES = 300

/** Commands do not wait for a terminal that is not there, and leave out colors. */
const QUIET = { NO_COLOR: '1', TERM: 'dumb', PAGER: 'cat', GIT_PAGER: 'cat', GIT_TERMINAL_PROMPT: '0' }

/**
 * A tool that runs shell commands. This is no sandbox: a command can do whatever the user of this process can, also outside the workspace,
 * and a program that it starts can read files that the other tools keep closed. On Linux it cannot get more rights, such as with sudo.
 */
export function commandTools<C = unknown>({
  workspaceRoot,
  allowSecretFiles = false,
  approve,
  env = {},
  secrets = [],
  maxOutputBytes = 30_000,
}: CommandToolsOptions<C>): CommandTools<C> {
  if (process.platform === 'win32') throw new ConfigError(CONFIG.noShell)
  checkOutputBytes(maxOutputBytes)
  const open = openWorkspace<C>({ workspaceRoot, allowSecretFiles })

  const run = toolMaker<C, 'write'>('write', open)(
    'run_command',
    MSG.commandDescription,
    {
      command: { type: 'string', pattern: '\\S', description: MSG.command },
      cwd: { type: 'string', description: MSG.cwd },
      timeout_seconds: { type: 'integer', minimum: 1, maximum: MAX_SECONDS, description: MSG.timeoutSeconds(DEFAULT_SECONDS, MAX_SECONDS) },
    },
    ['command'],
    async (input, workspace, signal) => {
      const { command, cwd, timeoutMs } = await request(input, workspace)
      const { full } = await workspace.locate(cwd)
      const {
        exitCode,
        timedOut,
        output: raw,
      } = await runShell(command, {
        cwd: full,
        timeoutMs,
        signal,
        maxBytes: maxOutputBytes - NOTE_BYTES,
        env: { ...withoutSecrets(process.env), ...QUIET, ...env },
      })
      const output = redact(raw, [...secrets, ...(allowSecretFiles ? [] : await valuesOfSecretFiles(workspace.root, full))])
      const status = timedOut ? MSG.commandTimedOut(timeoutMs / 1000) : exitCode === null ? MSG.commandKilled : MSG.exitCode(exitCode)
      return {
        content: `${status}\n${output.trim() || MSG.noOutput}`,
        data: { command, exitCode, timedOut },
        ...((timedOut || exitCode !== 0) && { isError: true }),
      }
    },
  )

  return {
    tools: [run],
    async authorize({ name, arguments: input }, { effect }, context, signal) {
      if (name !== run.name) return effect === 'read' ? 'allow' : { deny: MSG.needsUser }
      let asked: CommandRequest
      try {
        asked = await request(input, await open(context))
      } catch (error) {
        if (error instanceof ToolFailure) return { deny: error.message }
        throw error
      }
      return verdict(await approve(asked, context, signal), MSG.commandRefused)
    },
  }
}

async function request(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the schema has checked it
  { command, cwd = '.', timeout_seconds: seconds = DEFAULT_SECONDS }: Record<string, any>,
  workspace: Workspace,
): Promise<CommandRequest> {
  if (command.includes('\0')) throw new ToolFailure(MSG.commandNul)
  const { full, path } = await workspace.locate(cwd)
  if (!(await stat(full)).isDirectory()) throw new ToolFailure(MSG.notADirectory(cwd))
  const { forbidden, dangerous } = checkCommand(command, workspace.root, full, !workspace.hides('.env'))
  if (forbidden) throw new ToolFailure(MSG.notRun(forbidden))
  return { command, cwd: path || '.', timeoutMs: seconds * 1000, ...(dangerous && { danger: dangerous }) }
}
