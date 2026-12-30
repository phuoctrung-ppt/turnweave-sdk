import { parallelReads } from './tools/parallel-reads.ts'
import { resolve } from 'node:path'
import { ConfigError, type GatewayOptions, type ClientTool, type Tool, type ToolCall, type Verdict } from '@turnweave/gateway'
import type { Answer, WorkspaceOptions } from './config/options.ts'
import { RULE_CONFIG } from './messages/config.ts'
import type { PermissionRules } from './policy/permissions.ts'
import { checkMode, profileAuthorization } from './profile-authorization.ts'
import { loadProjectInstructions, projectPrompt } from './prompts/project-instructions.ts'
import { codingPrompt, type CodingMode } from './prompts/prompt.ts'
import { builtinSkills, loadSkills, skillsPrompt, type SkillDirectory } from './skills/catalog.ts'
import { skillTool } from './skills/tool.ts'
import { editingTools, type FileChange } from './tools/file-edit.ts'
import { codingTools } from './tools/file-tools.ts'
import { commandTools, type CommandRequest } from './tools/shell.ts'

/** What the user is asked. */
export type ApprovalRequest = { kind: 'change'; change: FileChange } | { kind: 'command'; command: CommandRequest }

type PerTurn<C, T> = T | ((context: C) => T)

export interface CodingAgentOptions<C> extends WorkspaceOptions<C> {
  /** Extra names when checking rules without mounting the associated tool. */
  extensionNames?: string[]
  /** Adds read_files with the same policy as each underlying read_file. */
  parallelReads?: boolean
  /**
   * Shows a change or command to the user and returns `true` only when they approve it, or `{ deny }` with a reason for the model. The
   * signal aborts when the turn is cancelled. Unset: nobody can be asked, so only what `permissions` or `auto` allow happens.
   */
  approve?(request: ApprovalRequest, context: C, signal: AbortSignal): Answer | Promise<Answer>
  /**
   * - `ask`: changes and commands need a rule or the approval. The default when there is an `approve`.
   * - `auto`: they run without asking. Dangerous commands are refused.
   * - `read-only`: none of them runs. The default without an `approve`.
   * - `plan`: like `read-only`, and the model answers with a plan.
   */
  mode?: PerTurn<C, CodingMode>
  permissions?: PerTurn<C, PermissionRules>
  /** Added to the prompt of this package, for example who the assistant is and what your surface can show. */
  instructions?: string | ((context: C) => string | Promise<string>)
  /** Puts AGENTS.md, or CLAUDE.md, from the root of the workspace into the prompt of every turn. Default: true. */
  projectInstructions?: boolean
  /**
   * Directories with skills, see `loadSkills`. The prompt lists the skills, and the tool `load_skill` loads one. Of the same name the first
   * counts. Default: only `builtinSkills`. An empty list turns skills off, and so the tool.
   */
  skills?: PerTurn<C, readonly SkillDirectory[]>
  /** More tools. Those with the effect `write` need `authorize`. */
  tools?: readonly Tool<C>[]
  /** Decides on your own `write` tools. Rules and modes come first. */
  authorize?: GatewayOptions<C>['authorize']
  /** Added to the environment of commands, see `commandTools`. */
  env?: Readonly<Record<string, string>>
  /** Values that must not reach the model through the output of commands, such as the API key. */
  secrets?: readonly string[]
  /** Longest result of a tool. Default: 30000. */
  maxOutputBytes?: number
}

/** The options of the gateway that make an agent for software work. Spread them into `createGateway`, and replace what you want otherwise. */
export type CodingAgent<C> = Required<Pick<GatewayOptions<C>, 'limits'>> & {
  tools: Tool<C>[]
  instructions(context: C): Promise<string>
  authorize(call: ToolCall, tool: Readonly<Tool<C> | ClientTool>, context: C, signal: AbortSignal): Promise<Verdict>
}

/** Everything an agent for software work needs besides a model: tools, rules, prompt and limits. It keeps nothing between two turns. */
export function codingAgent<C = undefined>(options: CodingAgentOptions<C>): CodingAgent<C> {
  const { tools: own = [], projectInstructions = true, skills = [builtinSkills] } = options
  const { allowSecretFiles, maxOutputBytes } = options
  // Later the process may work in another directory.
  const workspaceRoot = typeof options.workspaceRoot === 'string' ? resolve(options.workspaceRoot) : options.workspaceRoot
  const workspace = { workspaceRoot, ...(allowSecretFiles !== undefined && { allowSecretFiles }) }
  const sized = { ...workspace, ...(maxOutputBytes !== undefined && { maxOutputBytes }) }
  const edits = { ...workspace, approve: () => false }
  const commands = { ...sized, env: options.env, secrets: options.secrets, approve: () => false }
  const withCommands = process.platform !== 'win32'

  const skillsOf = (context: C) => {
    const directories = typeof skills === 'function' ? skills(context) : skills
    for (const { source } of directories) if (!/^[\w-]+$/.test(source)) throw new ConfigError(RULE_CONFIG.skillSource(source))
    return directories
  }
  const withSkills = typeof skills === 'function' || skills.length > 0
  if (typeof skills !== 'function') skillsOf(undefined as C)

  const builtin: Tool<C>[] = [
    ...codingTools<C>(sized),
    ...editingTools<C>(edits).tools,
    ...(withCommands ? commandTools<C>(commands).tools : []),
    ...(withSkills ? [skillTool<C>(skillsOf, maxOutputBytes ?? 30_000)] : []),
  ]
  if (options.parallelReads) {
    const share = Math.floor((maxOutputBytes ?? 30_000) / 4)
    const reader = codingTools<C>({ ...workspace, maxOutputBytes: share }).find(({ name }) => name === 'read_file')!
    builtin.push(parallelReads(reader, (call, tool, context, signal) => profile.authorize(call, tool, context, signal)))
  }
  const names = builtin.map(({ name }) => name)
  // A name in a rule must not depend on the system or on other options, or the same settings would fail elsewhere.
  const known = [...new Set([...names, 'run_command', 'load_skill'])]
  for (const { name } of own) if (known.includes(name)) throw new ConfigError(RULE_CONFIG.sameName(name))
  const authorize = profileAuthorization(options, workspaceRoot, names, withCommands)
  const mode = options.mode ?? (options.approve ? 'ask' : 'read-only')
  const modeOf = (context: C) => checkMode(typeof mode === 'function' ? mode(context) : mode)

  const profile: CodingAgent<C> = {
    tools: [...builtin, ...own],
    // Enough for a change with its tests. Each request costs, and calls made in one reply hardly do, so that the rounds are the real bound. A command has a time limit of its own, below this one.
    limits: { maxRounds: 50, maxToolCalls: 400, toolTimeoutMs: 610_000 },

    async instructions(context) {
      const added = typeof options.instructions === 'function' ? await options.instructions(context) : options.instructions
      const project = projectInstructions
        ? await loadProjectInstructions(typeof workspaceRoot === 'function' ? await workspaceRoot(context) : workspaceRoot)
        : undefined
      const list = withSkills ? skillsPrompt((await loadSkills(skillsOf(context))).skills) : undefined
      return [codingPrompt(modeOf(context), withCommands), added, project && projectPrompt(project), list].filter(Boolean).join('\n\n')
    },

    authorize,
  }
  return profile
}
