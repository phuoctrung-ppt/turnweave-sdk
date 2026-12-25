/**
 * User-facing CLI messages: command help, TUI labels, transcript text and
 * provider recovery guidance. Parameterized messages are functions.
 */
export const CLI_MESSAGES = {
  programDescription: 'Keelson: agent harness for engineering work, powered by Ollama and other providers',
  modelOption: 'Model to use (overrides config)',
  ollamaHostOption: 'Ollama endpoint (overrides config)',
  providerOption: 'Provider to use (overrides config)',
  projectOption: 'Project directory (defaults to the current directory or project.dir in user config)',
  configDirOption: 'User config directory (defaults to ~/.config/keelson)',
  promptOption:
    'Run a single prompt without the TUI and print JSON-line events; tools that require approval are denied',
  imageOption: 'PNG, JPEG or WebP file to send with --prompt or a workflow; repeat for up to 4 images',
  imageNeedsPrompt: '--image works with --prompt or a workflow. In the chat, write the path of the image in your message',
  imageWithAgent: '--image does not work with a subagent. Write the path of the image in its task instead',
  workflowDescription: (names: string) =>
    `Run a workflow without the TUI for testing (${names}); prints JSON lines. Put -- before arguments that start with -`,
  unknownWorkflow: (name: string, names: string) =>
    `Unknown workflow: ${name}. Choose one of: ${names}`,
  skillsDescription: 'Inspect the skill catalog',
  skillsListDescription: 'List loaded skills and report catalog errors',
  indexDescription: 'Build or query the workspace AST and optional semantic code index',
  indexBuildDescription: 'Build the index incrementally; skipped when nothing changed unless --force is given',
  indexEmbeddingsOption: 'Also compute embeddings with the configured backend (embedded CPU model by default)',
  indexForceOption: 'Publish a new index generation even when nothing changed',
  indexStatusDescription: 'Show index metadata without writing or contacting providers',
  indexSearchDescription: 'Search code symbols; read-only, including when no saved index exists',
  indexPathOption: 'Limit results to a workspace directory or file',
  indexLimitOption: 'Number of symbols to return (1–20)',
  jsonOption: 'Print machine-readable output',
  invalidLimit: 'must be an integer from 1 to 20',
  trustEndpointDescription: 'Trust an endpoint proposed by the project config for the current project',
  invalidEndpoint: (url: string) => `Endpoint must be an http or https URL: ${url}`,
  trustedEndpoint: (origin: string, dir: string) => `Trusted ${origin} for ${dir}`,
  configDescription: 'Manage user config',
  initDescription:
    'Create a sample user config (owner-only permissions); never overwrites an existing file',
  initCreated: (path: string) =>
    `Created ${path} (chmod 600). Declare providers under the "providers" field.`,
  initExists: (path: string) => `${path} already exists; no changes made.`,
  configPathDescription: 'Print the user config path',
} as const

export const RECOVERY_MESSAGES = {
  actions: {
    auth: 'Check the credential in user config, then choose /provider.',
    model_not_found: 'Use /model to choose an available model.',
    rate_limit: 'Wait for the quota to recover, then press Ctrl+R.',
    unavailable: 'Check the endpoint/connection with /doctor; press Ctrl+R to retry.',
    server: 'The provider is failing; press Ctrl+R to retry after the backoff.',
    incompatible_history: 'Choose a compatible provider or use /reset to start a new context.',
    context_exceeded:
      'Increase agent.contextWindow in ~/.config/keelson/config.json to match the model and reopen the CLI, or reduce the request content.',
    invalid_stream: 'Check the provider with /doctor before continuing.',
  } as Record<string, string>,
  fallback: 'Use /doctor to inspect the provider, or adjust the request.',
} as const

export const TRANSCRIPT_MESSAGES = {
  imageAttached: (name: string, width: number, height: number, tokens: number) =>
    `Attached ${name} · ${width}×${height} · about ${tokens.toLocaleString('en-US')} tokens`,
  queuedDelegation: (agentType: string, task: string) => `Delegated to ${agentType}: ${task}`,
  subagentStatus: (agentType: string, childId: string, status: string, pid?: number) =>
    `Subagent ${agentType} ${childId.slice(0, 8)} · ${status}${pid ? ` · PID ${pid}` : ''} · /subagents to view`,
  workflowPermissionReadOnly: 'read-only',
  workflowPermissionApproval: 'per tool approval',
  workflowStarted: (skill: string, scope: string, workflow: string, permission: string) =>
    `skill: ${skill} (${scope}) · workflow ${workflow} · permission ${permission}`,
  skillLoaded: (name: string) => `skill loaded: ${name}`,
  skillTrace: (action: string, outcome: string) => `skill ${action}: ${outcome}`,
  unverifiedDraft: 'Last draft answer (unverified: it did not pass the completion checks):',
  loopStopped: (reason: string, iteration: number, toolCalls: number) =>
    `loop stopped: ${reason} (iteration ${iteration}, tool calls ${toolCalls})`,
  runningTool: (name: string, summary: string) => `[running] ${name} ${summary}`,
  noLog: 'No log yet.',
} as const

export const APPROVAL_MESSAGES = {
  anotherRunActive: 'Another run is already active',
} as const

export const SKILLS_CLI_MESSAGES = {
  noSkills: 'No skills loaded.',
  userOnly: ' [user only]',
} as const

export const DIFF_MESSAGES = {
  moreLines: (hidden: number) => `... ${hidden} more diff lines`,
} as const

export const APP_MESSAGES = {
  journalWriteFailed: (error: string) => `Could not write journal: ${error}`,
  turnCancelled: 'Turn cancelled. The session is preserved.',
  emptyModelReply: 'The model returned no answer. Try a more specific request or switch models.',
  loadingModels: 'Loading models…',
  loadingSessions: 'Loading sessions…',
  ambiguousOutputId: 'Ambiguous output ID; use the full ID.',
  outputNotFound: (token: string) => `Output not found: ${token}`,
  noToolOutput: 'No tool output yet.',
  checkingConnection: 'Checking connection…',
  ambiguousSubagentId: 'Ambiguous subagent ID.',
  subagentNotFound: (token: string) => `Subagent not found: ${token}`,
  updatingSession: 'Updating session…',
  subagentCancelled: 'Subagent cancelled. The main session is preserved.',
  waitingRetry: 'Waiting to retry.',
  processingRequest: 'Processing request.',
  mainRunningBackground: 'Main is running in the background · Esc to return to main',
  mainReady: 'Main is ready · Esc to return to main',
  providerError: (code: string) => `Provider error · ${code}`,
  retryUnfinished: 'Ctrl+R to retry the unfinished request · Esc to keep typing',
  summary: (text: string) => `Summary: ${text}`,
  followingLive: 'Following live',
  scrollPaused: 'Scroll paused',
  followFooter: ' · f follow · PgUp/PgDn scroll',
  childFooter: '←/→ Home/End column · Ctrl+C cancel child · Esc to return to main',
  loadingCancel: ' · Esc to cancel',
  outputFooter: 'PgUp/PgDn page · ←/→ Home/End column · / find · Enter expand/collapse · [/] tool · Esc close',
  runningFooter: 'Main is running · draft preserved · + output · @agent delegate · Ctrl+B subagents',
  attachedFooter: 'Esc to return to main · Ctrl+B subagent list',
  viewingHistory: 'Viewing history · scroll down or PgDn for the latest · click a tool line to expand it',
  gitCommand: 'Show branch, changes and a summary diff',
  retryAfter: (seconds: number) => `Retry in ${seconds}s · Esc/Ctrl+C to cancel`,
  helpHint: 'Type /help or ? to see shortcuts.',
  pendingTrustWarning: (host: string) => `Warning: the project proposed an untrusted endpoint: ${host}`,
  pendingTrustHint: (host: string) =>
    `  run "keelson trust-endpoint ${host}" if you trust this endpoint`,
} as const

export const PANEL_MESSAGES = {
  noResults: 'No results.',
  paletteFooter: 'Ctrl+P toggle · Tab accept · Esc close',
  chooseProvider: 'Choose provider',
  chooseModel: 'Choose model',
  chooseSession: 'Choose a session to resume',
  subagentPicker: 'Subagent · select to view log',
  current: '[current]',
  currentShort: 'current',
  applyFooter: '↑/↓ select · Enter apply · Esc cancel',
  resumeFooter: '↑/↓ select · Enter resume · Esc close',
  subagentFooter: '↑/↓ select · Enter open private log · Esc close',
  page: (page: number, totalPages: number, column: number, lines: number, query?: string) =>
    `Page ${page}/${totalPages} · column ${column + 1} · ${lines} lines${query ? ` · find: ${query}` : ''}`,
  collapsed: 'Collapsed. Press Enter to expand.',
  noMatchingLines: 'No matching lines.',
  onboardingTitle: 'Get started with keelson',
  helpTitle: 'Help and shortcuts',
  onboardingBody:
    'Run keelson config init, choose /provider and /model; use /doctor to check the connection.',
  helpInput: 'Ctrl+J newline · Enter send · Ctrl+P palette',
  helpHistory: '↑/↓ history/line · Ctrl+A/E start/end of line',
  helpDraft: 'While main is running: draft preserved · @agent delegates in the background',
  helpSubagents: 'Ctrl+B or /subagents view logs · Esc to return to main',
  helpControl: 'Ctrl+R retry · Ctrl+G git · Ctrl+C cancel task/exit',
  helpFooter: (page: number, totalPages: number) =>
    `${page}/${totalPages} · PgUp/PgDn more · Esc close`,
} as const

export const VIEW_MESSAGES = {
  outputHint: '  +',
  outputHintOpen: '  −',
  toolMoreLines: (count: number) => `… ${count} more lines · + opens the full output`,
  untrustedPrefix: 'Warning:',
  untrustedHintPrefix: '  run',
  phases: {
    understanding: 'Clarifying the request',
    planning: 'Planning',
    executing: 'Executing',
    observing: 'Reading results',
    recovering: 'Handling an error',
    verifying: 'Verifying',
    reviewing: 'Reviewing',
    completing: 'Completing',
    done: 'Done',
    stopped: 'Stopped',
    prompt_received: 'Request received',
  } as Record<string, string>,
  subagentCancelFooter: 'Ctrl+C to cancel · /subagents for details',
  subagentCancelShort: '  Ctrl+C to cancel',
  diffMore: (count: number) => `… ${count} more lines`,
  approvalFooter: '[y] apply   [n / Esc] reject   Ctrl+C cancel turn',
  approvalFooterAlways: (label: string) => `[y] apply   [a] always: ${label}   [n / Esc] reject   Ctrl+C cancel turn`,
  choiceFooter: '↑/↓ select · Tab/Enter fill · Esc close',
  previousLines: (count: number, text: string) => `… ${count} previous lines\n${text}`,
} as const

export const GIT_PANEL_MESSAGES = {
  changedFiles: (count: number) => `${count} changed file${count === 1 ? '' : 's'}`,
  moreFiles: (count: number) => `… ${count} more file${count === 1 ? '' : 's'}`,
  notRepository: 'Not inside a git repository.',
  footer: 'Ctrl+G close · /git refresh',
} as const


export const SESSION_MESSAGES = {
  cannotRenameWhileRunning: 'Cannot rename the session while a turn is running',
  cannotTagWhileRunning: 'Cannot tag the session while a turn is running',
  invalidModelsResponse: 'invalid models response',
  invalidModelName: 'invalid model name',
  modelsLoadFailed: (endpoint: string, message: string) =>
    `Could not load the Ollama model list (${endpoint}): ${message}`,
  cannotChangeProviderWhileRunning: 'Cannot change provider while a turn is running',
  providerNotDeclared: (id: string) => `Provider "${id}" is not declared`,
  missingAgentName: 'Agent name required after @. Example: @explorer find files',
  missingAgentNameAfterKeyword: 'Agent name required after @agent. Example: @agent explorer find files',
  missingAgentTask: 'Agent task required. Example: @explorer find files',
  subagentsDisabled: 'Subagents are not enabled.',
  sessionClosing: 'The session is closing',
  anotherRunActive: 'Another run is already active',
  missingAgentNameShort: 'Missing agent name',
  cannotChangeReasoningWhileRunning: 'Cannot change the reasoning level while a turn is running',
  cannotChangeModelWhileRunning: 'Cannot change model while a turn is running',
  cannotResetWhileRunning: 'Cannot reset while a turn is running',
  cannotResumeWhileRunning: 'Cannot load a session while a turn is running',
  ambiguousSession: (sessionId: string) =>
    `Multiple sessions match "${sessionId}"; enter the full ID.`,
  sessionNotFound: (sessionId: string) => `Session not found: ${sessionId}`,
  cannotChangePolicyWhileRunning: 'Cannot change policy mode while a turn is running',
  cannotCompactWhileRunning: 'Cannot compact while a turn is running',
  skillsReloaded: (count: number, warnings: number) =>
    `Reloaded ${count} skill${count === 1 ? '' : 's'}${warnings > 0 ? `, ${warnings} warning${warnings === 1 ? '' : 's'} (see /skills)` : ''}.`,
  mcpToolsLoaded: (count: number) => `Loaded ${count} MCP tool${count === 1 ? '' : 's'}.`,
  sessionResumed: (id: string, messages: number, truncatedTail: boolean) =>
    `Loaded session ${id} (${messages} message${messages === 1 ? '' : 's'})${truncatedTail ? '. The truncated final journal line was ignored.' : ''}`,
  endpointNotProbed: (id: string, type: string) =>
    `${id} (${type}): not probed; no test request was sent`,
  modelNotOnEndpoint: (model: string) =>
    `${model} is not available on the endpoint; pull it with ollama pull`,
  toolCallingNotProbed: 'model tool-calling capability has not been probed',
  endpointUntrusted: (host: string) =>
    `the project proposed ${host} but it is not trusted yet`,
  alwaysEdits: 'all file edits this session',
  alwaysCommand: 'this exact command this session',
  sessionApproved: (tool: string, summary: string) => `Auto-approved ${tool} (allowed for this session): ${summary}`,
  approvalWrite: (path: string) => `write ${path}`,
  approvalReplace: (path: string) => `replace in ${path}`,
  approvalReplacements: (count: number, path: string) => `${count} replacements in ${path}`,
  approvalDelete: (path: string) => `PERMANENTLY DELETE ${path} (cannot be undone)`,
} as const
