import { relative, resolve, sep } from 'node:path'
import { ConfigError, type ClientTool, type Tool, type ToolCall, type Verdict } from '@turnweave/gateway'
import type { Answer } from './config/options.ts'
import { RULE_CONFIG } from './messages/config.ts'
import { RULES as MSG } from './messages/policy.ts'
import { allows, denial, parseRules, type PermissionRules, type Subject } from './policy/permissions.ts'
import type { CodingMode } from './prompts/prompt.ts'
import type { ApprovalRequest, CodingAgentOptions } from './profile.ts'
import { editingTools } from './tools/file-edit.ts'
import { openWorkspace } from './tools/define.ts'
import { commandTools } from './tools/shell.ts'
import { ToolFailure } from './workspace/workspace-paths.ts'

const MODES: readonly CodingMode[] = ['ask', 'auto', 'read-only', 'plan']

/** Validate both the mode used in the prompt and the mode used for authorization. */
export function checkMode(value: CodingMode): CodingMode {
  if (!MODES.includes(value)) throw new ConfigError(RULE_CONFIG.mode(value))
  return value
}

/** Build the same per-turn decision for an agent and for noninteractive rechecks. */
export function profileAuthorization<C>(
  options: CodingAgentOptions<C>,
  workspaceRoot: CodingAgentOptions<C>['workspaceRoot'],
  names: readonly string[],
  withCommands: boolean,
): (call: ToolCall, tool: Readonly<Tool<C> | ClientTool>, context: C, signal: AbortSignal) => Promise<Verdict> {
  const { approve, mode = approve ? 'ask' : 'read-only', permissions = {}, tools: own = [], extensionNames = [] } = options
  const { allowSecretFiles, maxOutputBytes } = options
  const workspace = { workspaceRoot, ...(allowSecretFiles !== undefined && { allowSecretFiles }) }
  const open = openWorkspace<C>(workspace)
  interface Asked {
    context: C
    ask(request: ApprovalRequest): Answer | Promise<Answer>
  }
  const root = typeof workspaceRoot === 'function' ? ({ context }: Asked) => workspaceRoot(context) : workspaceRoot
  const edits = { ...workspace, approve: () => false }
  const commands = { ...workspace, maxOutputBytes, env: options.env, secrets: options.secrets, approve: () => false }
  const checkEdit = editingTools<Asked>({ ...edits, workspaceRoot: root, approve: (change, { ask }) => ask({ kind: 'change', change }) })
  const checkCommand = withCommands
    ? commandTools<Asked>({ ...commands, workspaceRoot: root, approve: (command, { ask }) => ask({ kind: 'command', command }) })
    : undefined
  const known = [...new Set([...names, 'run_command', 'load_skill'])]
  const parse = (rules: PermissionRules) => parseRules(rules, known, [...own.map(({ name }) => name), ...extensionNames])
  const fixedRules = typeof permissions === 'function' ? undefined : parse(permissions)
  if (typeof mode !== 'function') checkMode(mode)
  const modeOf = (context: C) => checkMode(typeof mode === 'function' ? mode(context) : mode)
  const rulesOf = (context: C) => fixedRules ?? parse((permissions as (context: C) => PermissionRules)(context))

  async function subjectOf({ name, arguments: input }: ToolCall, context: C): Promise<Subject | undefined> {
    if (name === 'read_files' && Array.isArray(input.paths)) {
      const subjects = await Promise.all(input.paths.map(path => subjectOf({ id: 'read', name: 'read_file', arguments: { path } }, context)))
      return { paths: subjects.flatMap(item => (item && 'paths' in item ? item.paths : [])) }
    }
    if (name === 'run_command') return { command: String(input.command) }
    if (name === 'load_skill') return { paths: [String(input.name)] }
    const asked = typeof input.path === 'string' ? input.path : '.'
    const workspace = await open(context)
    try {
      const { path } = await workspace.locateNew(asked)
      const direct = relative(workspace.root, resolve(workspace.root, asked)).split(sep).join('/')
      return { paths: [...new Set([path || '.', direct || '.'])] }
    } catch (error) {
      if (error instanceof ToolFailure) return undefined
      throw error
    }
  }

  return async (call, tool, context, signal) => {
    const isOwn = !names.includes(call.name)
    const rules = rulesOf(context)
    const current = modeOf(context)
    const subject = isOwn ? undefined : await subjectOf(call, context)
    const denied = denial(rules, call.name, subject)
    if (denied) return { deny: denied }
    if (tool.effect === 'read') return 'allow'
    if (current === 'read-only' || current === 'plan') return { deny: MSG.readOnly }
    if (isOwn) {
      if (allows(rules, call.name)) return 'allow'
      return options.authorize ? options.authorize(call, tool, context, signal) : { deny: MSG.noOneToAsk }
    }
    const ask: Asked['ask'] = request => {
      const danger = request.kind === 'command' ? request.command.danger : undefined
      if (current === 'auto') return danger ? { deny: MSG.blocked(danger) } : true
      if (!danger && allows(rules, call.name, subject)) return true
      return approve ? approve(request, context, signal) : { deny: MSG.noOneToAsk }
    }
    const check = call.name === 'run_command' ? checkCommand! : checkEdit
    return check.authorize(call, tool as unknown as Tool<Asked>, { context, ask }, signal)
  }
}
