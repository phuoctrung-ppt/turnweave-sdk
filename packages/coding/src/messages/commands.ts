/**
 * User-facing slash-command text: descriptions, help output and responses.
 * Parameterized messages are functions.
 */
export const COMMAND_MESSAGES = {
  descriptions: {
    help: 'Show the command list',
    model: 'Show or change the active model',
    reasoning: 'Show or change how much the model reasons: /reasoning off|low|medium|high|max|xmax',
    provider: 'List or change the active provider',
    permissions: 'Show current tool permissions',
    sessions: 'List saved sessions (picker)',
    resume: 'List or load a saved session',
    name: 'Name the current session: /name <name>',
    tag: 'Tag the current session: /tag a, b',
    context: 'Show the message count and estimated context tokens',
    compact: 'Compact the conversation history',
    cost: 'Show session usage',
    doctor: 'Check the endpoint, credential and capabilities',
    reset: 'Start a new context (the old session is kept)',
    skills: 'List skills (use /skills reload to reload from disk)',
    mcp: 'Show MCP server status (from .mcp.json)',
    agents: 'List built-in and customized subagents (.agents/agents)',
    agent: 'Call a subagent by name: /agent <name> <task>',
    subagents: 'List running/finished subagent processes',
    output: 'Show full tool output (latest, or by id/name)',
    exit: 'Exit',
  },
  helpShortcuts:
    'Shortcuts: Ctrl+C cancel/exit · Esc cancel turn or clear input · ↑/↓ history · Tab/Enter fill command',
  currentModel: (model: string, provider: string) => `Current model: ${model} (provider ${provider})`,
  reasoning: (level: string, sent?: string, reason?: 'protocol' | 'unsupported' | 'refused') => {
    if (sent) return `Reasoning: ${level}${sent === level ? '' : ` (sent as ${sent})`}`
    if (reason === 'protocol') return `Reasoning: ${level} (not sent: this provider type doesn't support it yet)`
    if (reason) return `Reasoning: ${level} (not sent: this model doesn't accept it and uses its default)`
    return `Reasoning: ${level} (the model uses its default)`
  },
  reasoningUnknown: (value: string, levels: string) => `Unknown reasoning level "${value}". Use one of: ${levels}`,
  modelChanged: (model: string) => `Switched to model: ${model}`,
  providerChanged: (id: string, endpoint: string, model: string) =>
    `Switched to provider ${id} (${endpoint}). Model: ${model}`,
  permissionsMode: (mode: string) => `Mode: ${mode}`,
  permissionsRead: '  read      : automatically allowed inside the workspace',
  permissionsPlanDenied: '  write/execute/external: denied (plan mode is read-only)',
  permissionsAsk: '  write/execute/external: ask before each run',
  noSavedSessions: 'No saved sessions.',
  currentSessionName: (name: string) => `Current session name: ${name}`,
  sessionHasNoName: 'The current session has no name.',
  renameUnavailable: 'Renaming the session is unavailable.',
  sessionRenamed: (name: string) => `Session renamed: ${name}`,
  noTags: 'No tags.',
  taggingUnavailable: 'Tagging is unavailable.',
  tagsSet: (tags: string) => `Tags set: ${tags}`,
  contextStats: (messages: number, estimatedTokens: number) =>
    `Messages: ${messages}\nEstimated tokens: ${estimatedTokens} (chars4-v1, not billing)`,
  compacted: (removedMessages: number) =>
    `Compacted ${removedMessages} message${removedMessages === 1 ? '' : 's'}.`,
  cost: (inputTokens: number | string, outputTokens: number | string, cost: string) =>
    `Input tokens : ${inputTokens}\nOutput tokens: ${outputTokens}\nCost         : ${cost}`,
  resetDone: 'Created a new context. The old session is still saved.',
  skillsUsage: 'Usage: /skills or /skills reload',
  mcpReloadUnavailable: 'MCP reload is unavailable',
  noMcpServers: 'No MCP servers are configured. Add them to .mcp.json (mcpServers).',
  noAgents: 'No agents.',
  agentUsage: 'Agent name and task required. Example: /agent explorer find files',
  subagentsDisabled: 'Subagents are not enabled.',
  agentCompleted: '(agent finished)',
  noSubagents: 'No subagents.',
  noToolOutputs: 'No tool output yet.',
  ambiguousOutputPrefix: (token: string) =>
    `Multiple outputs match ID prefix "${token}"; enter the full ID.`,
  outputNotFound: (token: string) => `No output found for "${token}".`,
} as const

export const COMMAND_REGISTRY_MESSAGES = {
  duplicate: (name: string) => `Command already registered: /${name}`,
  unknown: (name: string) => `Unknown command: /${name}. Use /help to see the list.`,
} as const
