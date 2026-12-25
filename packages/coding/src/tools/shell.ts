import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { commandGuard } from '../policy/guards.js'
import { SHELL_MESSAGES as MSG } from '../messages/tools.js'
import { invalidInput, failure } from './file-read.js'
import { DEFAULT_MAX_OUTPUT_BYTES, processManager, type CapturedOutput, type ProcessOutcome } from './process-manager.js'
import { splitFilteredCheck } from '../verification/command-eligibility.js'
import type { ToolContext, ToolDefinition, ToolExecution } from './registry.js'

const DEFAULT_TIMEOUT_MS = 60_000
const MAX_TIMEOUT_MS = 600_000

interface RunCommandInput {
  command: string
  cwd?: string
  timeout_ms?: number
}

const runCommandTool: ToolDefinition = {
  name: 'run_command',
  description: MSG.description,
  inputSchema: {
    type: 'object',
    properties: {
      command: { type: 'string', description: MSG.command },
      cwd: { type: 'string', description: MSG.cwd },
      timeout_ms: { type: 'integer', description: MSG.timeoutDescription(DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS) },
    },
    required: ['command'],
    additionalProperties: false,
  },
  effect: 'execute',
  mutation: 'workspace',
  mutationSource: 'shell',
  paths: input => [(input as RunCommandInput).cwd ?? '.'],
  async execute(input, context: ToolContext): Promise<ToolExecution> {
    const { command, cwd = '.', timeout_ms = DEFAULT_TIMEOUT_MS } = input as RunCommandInput
    if (command.trim() === '') return invalidInput(MSG.commandEmpty)
    if (timeout_ms < 1 || timeout_ms > MAX_TIMEOUT_MS) {
      return invalidInput(MSG.timeoutInvalid(MAX_TIMEOUT_MS))
    }

    const guard = commandGuard(command)
    if (!guard.allowed) return { ok: false, error: { code: 'denied', message: guard.reason ?? MSG.blockedFallback } }

    const statusDir = makeStatusDir(command)
    try {
      const outcome = await processManager.run({
        command: statusDir ? statusPreservingScript(command, join(statusDir, 'status')) ?? command : command,
        cwd: resolve(context.policy.workspaceRoot, cwd),
        timeoutMs: timeout_ms,
        signal: context.signal,
        onOutput: context.onOutput,
        maxOutputBytes: context.maxOutputBytes,
      })
      if (outcome.status === 'exited') context.onExited?.({ truncated: outcome.stdoutOmitted > 0 || outcome.stderrOmitted > 0 })
      return toExecution(outcome, context.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES, guard.warning)
    } finally {
      if (statusDir) rmSync(statusDir, { recursive: true, force: true })
    }
  },
}

/** A scratch directory for the check's exit status, only for a command that pipes a check into a filter. */
function makeStatusDir(command: string): string | undefined {
  if (!splitFilteredCheck(command)?.filter) return undefined
  try {
    return mkdtempSync(join(tmpdir(), 'keelson-check-'))
  } catch {
    return undefined
  }
}

function shellQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`
}

/**
 * Rewrites `<lead> && <check> | <filter>` so the shell reports the check's own exit status instead of the
 * filter's (/bin/sh has no pipefail). Returns undefined for any command that is not a filtered check.
 */
export function statusPreservingScript(command: string, statusFile: string): string | undefined {
  const split = splitFilteredCheck(command)
  if (!split?.filter) return undefined
  const file = shellQuote(statusFile)
  // The filter may stop reading early (head, grep -m1, grep -q); draining the pipe keeps the check from
  // dying of EPIPE, so its recorded status stays its own. A status above 128 is then a real crash.
  return `${split.lead}{ ${split.last}; echo $? > ${file}; } | { ${split.filter}; cat >/dev/null; }\n` +
    `s=$?; [ -s ${file} ] && s=$(cat ${file}); exit $s`
}

function toExecution(outcome: ProcessOutcome, maxBytes: number, warning?: string): ToolExecution {
  switch (outcome.status) {
    case 'spawn_failed':
      return failure(MSG.spawnFailed(outcome.message))
    case 'cancelled':
      return { ok: false, error: { code: 'cancelled', message: MSG.cancelled(formatOutput(outcome, maxBytes)) } }
    case 'timeout':
      return { ok: false, error: { code: 'timeout', message: MSG.timeout(formatOutput(outcome, maxBytes)) } }
    case 'exited': {
      const text = formatOutput(outcome, maxBytes)
      if (outcome.exitCode === 0) return { ok: true, output: (warning ? `⚠ ${warning}\n` : '') + text }
      const how = outcome.exitCode !== null ? MSG.exitCode(outcome.exitCode) : MSG.signal(String(outcome.signal))
      return failure(MSG.exitedWith(how, text))
    }
  }
}

function formatOutput(output: CapturedOutput, maxBytes: number): string {
  const parts: string[] = []
  if (output.stdout !== '') parts.push(output.stdout + omittedNote(output.stdoutOmitted, maxBytes))
  if (output.stderr !== '') parts.push('[stderr]\n' + output.stderr + omittedNote(output.stderrOmitted, maxBytes))
  return parts.join('\n') || MSG.noOutput
}

function omittedNote(omitted: number, maxBytes: number): string {
  return omitted > 0 ? MSG.omitted(omitted, maxBytes) : ''
}

export const shellTools: ToolDefinition[] = [runCommandTool]
