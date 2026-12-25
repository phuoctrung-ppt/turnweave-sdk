import type { CommandRegistry, CommandOutput } from './registry.js'
import { REASONING_LEVELS, isReasoningLevel, type ReasoningLevel } from '../config/schema.js'
import type { ReasoningStatus } from '../providers/reasoning.js'
import type { SubagentSummary } from './contracts.js'
import { COMMAND_MESSAGES as MSG } from '../messages/commands.js'

export interface DoctorCheck {
  name: string
  status: 'ok' | 'warn' | 'error' | 'unknown'
  detail: string
}

export interface SessionInfo {
  id: string
  name?: string
  tags: string[]
  status: string
  messages: number
  mtime: number
}

export interface ToolOutput {
  id: string
  name: string
  ok: boolean | undefined
  output: string
}

export interface CommandHost {
  model: string
  provider: { id: string; endpoint: string }
  providers(): { id: string; type: string; endpoint: string; model: string; active: boolean }[]
  setProvider(id: string): void
  policyMode: 'normal' | 'plan'
  usage: { inputTokens?: number; outputTokens?: number; costUsd: number | 'unknown' }
  contextStats(): { messages: number; estimatedTokens: number }
  setModel(model: string): void
  reasoningStatus(): ReasoningStatus
  setReasoning(level: ReasoningLevel): void
  reset(): Promise<void>
  resume(sessionId: string): Promise<string>
  listSessions(): Promise<string[]>
  /** Saved-session metadata (optional). */
  listSessionInfos?(): Promise<SessionInfo[]>
  /** Name the current session. */
  setName?(name: string): Promise<void>
  /** Tag the current session. */
  setTags?(tags: string[]): Promise<void>
  /** Current session name. */
  name?: string
  compact(): Promise<{ removedMessages: number }>
  doctor(): Promise<DoctorCheck[]>
  /** Workflows dispatched by the runtime before the command registry; used by /help. */
  workflows?(): { name: string; description: string }[]
  /** Skill catalog as text (name, scope, description, warnings). */
  skillCatalog(): string
  /** Reload the catalog from disk and return a result message. */
  reloadSkills(): string
  /** Status of configured MCP servers. */
  mcpStatus?(): { serverId: string; state: string; toolCount: number; resourceCount: number; promptCount: number; error?: { code: string; message: string } }[]
  /** Reload MCP from config (.mcp.json). */
  reloadMcp?(): Promise<string>
  /** Built-in and customized subagents. */
  agentsCatalog?(): string
  /** List spawned subagents. */
  listSubagents?(): SubagentSummary[]
  /** Full output of tools that have already run. */
  toolOutputs?(): ToolOutput[]
  /** Run a subagent by name and task. */
  runAgent?(...args: any[]): Promise<{ content: string; iterations: number; toolCallCount: number }>
  runSubagent?(...args: any[]): Promise<{ content: string; iterations: number; toolCallCount: number }>
  invokeAgent?(...args: any[]): Promise<{ content: string; iterations: number; toolCallCount: number }>
  callAgent?(...args: any[]): Promise<{ content: string; iterations: number; toolCallCount: number }>
  dispatchAgent?(input: string): { kind: string; name?: string; task?: string; message?: string }
}

export function registerBuiltinCommands(registry: CommandRegistry<CommandHost>): void {
  registry.register({
    name: 'help',
    description: MSG.descriptions.help,
    run: (_args, host) => {
      const lines = registry.list().map(command => `/${command.name.padEnd(12)} ${command.description}`)
      const workflows = host.workflows?.() ?? []
      if (workflows.length > 0) {
        lines.push('', 'Workflow:')
        for (const workflow of workflows) {
          lines.push(`/${workflow.name.padEnd(12)} ${workflow.description}`)
        }
      }
      lines.push('', MSG.helpShortcuts)
      return text(lines.join('\n'))
    },
  })

  registry.register({
    name: 'model',
    description: MSG.descriptions.model,
    run: (args, host) => {
      if (!args) return text(MSG.currentModel(host.model, host.provider.id))
      host.setModel(args)
      return text(MSG.modelChanged(args))
    },
  })

  registry.register({
    name: 'reasoning',
    description: MSG.descriptions.reasoning,
    run: (args, host) => {
      if (args) {
        if (!isReasoningLevel(args)) return { kind: 'error', text: MSG.reasoningUnknown(args, REASONING_LEVELS.join(', ')) }
        host.setReasoning(args)
      }
      const { level, sent, reason } = host.reasoningStatus()
      return text(MSG.reasoning(level, sent, reason))
    },
  })

  registry.register({
    name: 'provider',
    description: MSG.descriptions.provider,
    run: (args, host) => {
      if (!args) {
        return text(host.providers().map(p =>
          `${p.active ? '*' : ' '} ${p.id} (${p.type}) model=${p.model} endpoint=${p.endpoint}`).join('\n'))
      }
      try {
        host.setProvider(args)
      } catch (error) {
        return { kind: 'error', text: (error as Error).message }
      }
      const selected = host.providers().find(p => p.id === args)
      return text(MSG.providerChanged(args, selected?.endpoint ?? 'unknown', selected?.model ?? host.model))
    },
  })

  registry.register({
    name: 'permissions',
    description: MSG.descriptions.permissions,
    run: (_args, host) => text([
      MSG.permissionsMode(host.policyMode),
      MSG.permissionsRead,
      host.policyMode === 'plan'
        ? MSG.permissionsPlanDenied
        : MSG.permissionsAsk,
    ].join('\n')),
  })

  registry.register({
    name: 'sessions',
    aliases: ['session'],
    description: MSG.descriptions.sessions,
    run: async (_args, host) => {
      const lister = host.listSessionInfos
      if (lister) {
        const infos = await lister.call(host)
        if (infos.length === 0) return text(MSG.noSavedSessions)
        return text(infos.map(info => {
          const name = info.name ? `  ${info.name}` : ''
          const tags = info.tags && info.tags.length ? `  [${info.tags.join(', ')}]` : ''
          return `${info.id}${name}${tags}  (${info.messages} msg, ${info.status})`
        }).join('\n'))
      }
      const sessions = await host.listSessions()
      return text(sessions.length ? sessions.join('\n') : MSG.noSavedSessions)
    },
  })

  registry.register({
    name: 'resume',
    description: MSG.descriptions.resume,
    run: async (args, host) => {
      if (!args) {
        const lister = host.listSessionInfos
        if (lister) {
          const infos = await lister.call(host)
          if (infos.length === 0) return text(MSG.noSavedSessions)
          return text(infos.map(info => {
            const name = info.name ? `  ${info.name}` : ''
            const tags = info.tags && info.tags.length ? `  [${info.tags.join(', ')}]` : ''
            return `${info.id}${name}${tags}  (${info.messages} msg, ${info.status})`
          }).join('\n'))
        }
        const sessions = await host.listSessions()
        return text(sessions.length ? sessions.join('\n') : MSG.noSavedSessions)
      }
      return text(await host.resume(args))
    },
  })

  registry.register({
    name: 'name',
    aliases: ['rename', 'session-name'],
    description: MSG.descriptions.name,
    run: async (args, host) => {
      const name = args.trim()
      if (!name) {
        return text(host.name ? MSG.currentSessionName(host.name) : MSG.sessionHasNoName)
      }
      const setter = host.setName
      if (!setter) return { kind: 'error', text: MSG.renameUnavailable }
      await setter.call(host, name)
      return text(MSG.sessionRenamed(name))
    },
  })

  registry.register({
    name: 'tag',
    aliases: ['tags'],
    description: MSG.descriptions.tag,
    run: async (args, host) => {
      const tags = args.split(/[,\s]+/).map(t => t.trim()).filter(Boolean)
      if (tags.length === 0) {
        return text(MSG.noTags)
      }
      const setter = host.setTags
      if (!setter) return { kind: 'error', text: MSG.taggingUnavailable }
      await setter.call(host, tags)
      return text(MSG.tagsSet(tags.join(', ')))
    },
  })

  registry.register({
    name: 'context',
    description: MSG.descriptions.context,
    run: (_args, host) => {
      const stats = host.contextStats()
      return text(MSG.contextStats(stats.messages, stats.estimatedTokens))
    },
  })

  registry.register({
    name: 'compact',
    description: MSG.descriptions.compact,
    run: async (_args, host) => {
      const { removedMessages } = await host.compact()
      return text(MSG.compacted(removedMessages))
    },
  })

  registry.register({
    name: 'cost',
    description: MSG.descriptions.cost,
    run: (_args, host) => {
      const cost = host.usage.costUsd === 'unknown' ? 'unknown' : `$${host.usage.costUsd.toFixed(6)}`
      return text(MSG.cost(host.usage.inputTokens ?? 'unknown', host.usage.outputTokens ?? 'unknown', cost))
    },
  })

  registry.register({
    name: 'doctor',
    description: MSG.descriptions.doctor,
    run: async (_args, host) => {
      const checks = await host.doctor()
      return text(checks.map(c => `[${c.status}] ${c.name}: ${c.detail}`).join('\n'))
    },
  })

  registry.register({
    name: 'reset',
    aliases: ['clear'],
    description: MSG.descriptions.reset,
    run: async (_args, host) => {
      await host.reset()
      return text(MSG.resetDone)
    },
  })

  registry.register({
    name: 'skills',
    description: MSG.descriptions.skills,
    run: (args, host) => {
      if (args === '') return text(host.skillCatalog())
      if (args === 'reload') return text(host.reloadSkills())
      return { kind: 'error', text: MSG.skillsUsage }
    },
  })

  registry.register({
    name: 'mcp',
    description: MSG.descriptions.mcp,
    run: async (args, host) => {
      if (args === 'reload') {
        if (!host.reloadMcp) return { kind: 'error', text: MSG.mcpReloadUnavailable }
        return text(await host.reloadMcp())
      }
      const list = host.mcpStatus?.() ?? []
      if (list.length === 0) return text(MSG.noMcpServers)
      return text(list.map(s =>
        `${s.state === 'connected' ? '*' : ' '} ${s.serverId}: ${s.state} (tools=${s.toolCount}, resources=${s.resourceCount}, prompts=${s.promptCount})${s.error ? ` — ${s.error.code}: ${s.error.message}` : ''}`).join('\n'))
    },
  })

  registry.register({
    name: 'agents',
    description: MSG.descriptions.agents,
    run: (_args, host) => text(host.agentsCatalog?.() ?? MSG.noAgents),
  })

  registry.register({
    name: 'agent',
    description: MSG.descriptions.agent,
    run: async (args, host) => {
      const tokens = args.trim().split(/\s+/).filter(Boolean)
      if (tokens.length < 2) return { kind: 'error', text: MSG.agentUsage }
      const name = tokens[0]
      const task = tokens.slice(1).join(' ')
      if (!host.runAgent) return { kind: 'error', text: MSG.subagentsDisabled }
      try {
        const result = await host.runAgent(name, task)
        return text(result.content || MSG.agentCompleted)
      } catch (error) {
        return { kind: 'error', text: String(error) }
      }
    },
  })

  registry.register({
    name: 'subagents',
    description: MSG.descriptions.subagents,
    run: (_args, host) => {
      const list = host.listSubagents?.() ?? []
      if (list.length === 0) return text(MSG.noSubagents)
      return text(list.map(h => `${h.id.slice(0, 8)} ${h.type} ${h.status} - ${h.task}`).join('\n'))
    },
  })

  registry.register({
    name: 'output',
    description: MSG.descriptions.output,
    run: (args, host) => {
      const outputs = host.toolOutputs?.() ?? []
      if (outputs.length === 0) return text(MSG.noToolOutputs)
      const token = args.trim()
      const exact = outputs.find(output => output.id === token)
      const named = outputs.filter(output => output.name === token).at(-1)
      const prefixes = outputs.filter(output => output.id.startsWith(token))
      if (token && !exact && !named && prefixes.length > 1) {
        return { kind: 'error', text: MSG.ambiguousOutputPrefix(token) }
      }
      const selected = token === '' ? outputs.at(-1) : exact ?? named ?? prefixes[0]
      if (!selected) return { kind: 'error', text: MSG.outputNotFound(token) }
      return text(`[${selected.name}] ${selected.ok === undefined ? 'unknown' : selected.ok ? 'ok' : 'failed'}\n${selected.output}`)
    },
  })

  registry.register({
    name: 'exit',
    aliases: ['quit'],
    description: MSG.descriptions.exit,
    run: () => ({ kind: 'exit' }),
  })
}

function text(value: string): CommandOutput {
  return { kind: 'text', text: value }
}
