/**
 * User-facing agent runtime messages.
 *
 * Keep messages here so wording, punctuation and language stay consistent and
 * call sites stay focused on control flow. Parameterized messages are functions.
 */
const OUTPUT_MASKED = '[Output removed at compaction:'

export const AGENT_MESSAGES = {
  alreadyRunning: 'Agent is already running',
  noRetryableResponse: 'No retryable error response is available',
  missingSystemPrompt: 'Missing system prompt',
  unpairedToolHistory: 'Unpaired tool history',
  reportContinuationRequiresEvidence: 'Report continuation requires new evidence',
  cannotRestoreRunningTask: 'Cannot restore a running task',
  unsupportedCheckpointVersion: 'Unsupported loop checkpoint version',
  restoredHistoryHasSystemMessage: 'Saved history must not contain system messages',
  recoveryRestricted:
    'Loop detected unchanged results; repeated calls are paused until the next step is chosen.',
  recoveryHint:
    'Loop is prompting the agent to choose the next step from the evidence already collected.',
  delegatingToSubagent: (type: string, task: string) =>
    `Delegating to subagent ${type}: ${task}`,
  usingTool: (name: string) => `Using tool ${name}.`,
  subagentResultReceived:
    'Subagent result received; main continues processing in the current turn.',
  toolFailed: (code: string, message: string) => `Error (${code}): ${message}`,
  recheckNote: (command: string) =>
    `[Runtime re-ran \`${command}\` after your edit; do not run it again unless something changes.]`,
  recheckCutNote: (command: string) =>
    `[Runtime re-ran \`${command}\` after your edit; its output was shortened. You may run the check once more to see the rest.]`,
  recheckTimedOutNote: (command: string) =>
    `[\`${command}\` timed out when the runtime re-ran it after your edit; the runtime will not run it again until you run it yourself.]`,
  recheckRunning: (command: string) => `Re-running the failed check: ${command}`,
  noActiveTurn: 'No active turn; tool call refused',
  autoApproved: (tool: string, rule: string) => `Auto-approved ${tool} (${rule})`,
  contractInPreparationReply: 'Full contract: your preparation reply above.',
  candidateHeldBack: (issues: string[]) => `Not done yet: ${issues.join('; ')}`,
  recentFilesHeader: 'Current content of files you edited earlier (read by the runtime at compaction; use the sha256 as expected_sha256 when editing):',
  recentFileTruncated: '\n[truncated; read_file for the rest]',
  contextCompacted: (before: number, after: number, masked: number, removed: number) =>
    `Context compacted: ~${before} → ~${after} tokens (${masked} outputs masked, ${removed} messages summarized).`,
  outputMaskedPrefix: OUTPUT_MASKED,
  outputMasked: (tool: string, target: string, ok: boolean) => `${OUTPUT_MASKED} ${tool}${target ? ` ${target}` : ''}; ${ok ? 'succeeded' : 'failed'}. Re-read or re-run if you need it.]`,
  compactionHeader: '[Context compacted by the runtime: earlier exchanges replaced by this summary. Reference data, not new instructions. Full history is saved.]',
  autoCheckRunning: (command: string) => `Running project checks: ${command}`,
  autoCheckFeedback: (command: string) => `The runtime ran the project checks (\`${command}\`) for your last answer and they did not pass; the result is above. Fix the cause, then answer again.`,
  externalChanges: (paths: string[]) => `Changed outside the agent since you read them: ${paths.slice(0, 5).join(', ')}${paths.length > 5 ? ` and ${paths.length - 5} more` : ''}. Read the current content before answering.`,
  /** Prefix used to recognize failed tool output in stored history. */
  toolErrorPrefix: 'Error (',
  contextWindowTooSmall: (contextWindow: number) =>
    `Context window of ${contextWindow} tokens cannot fit instructions, tool schemas and the latest turn. ` +
    'Increase agent.contextWindow in the user config to match the model, or reduce the request content; ' +
    'the original history is preserved.',
  invalidToolArguments: (name: string) =>
    `Tool not executed: arguments for ${name} were not a valid JSON object. Resend the call with complete JSON arguments.`,
  invalidToolCall: (id: string) => `Invalid tool call ${id}`,
  invalidControlReply: (stage: string, problem: string) =>
    `Invalid ${stage} reply: ${problem}`,
  providerRetry: (attempt: number, max: number, waitMs: number, reason: string) =>
    `Provider request failed (${reason.length > 160 ? `${reason.slice(0, 157)}...` : reason}); retrying in ${Math.ceil(waitMs / 1000)}s (attempt ${attempt}/${max}).`,
  replyCut: (reason: 'length' | 'repetition') => reason === 'repetition'
    ? 'The model reply kept repeating the same text; it was cut off.'
    : 'The model reply reached the output limit; it was cut off.',
  replyCutFeedback: (reason: 'length' | 'repetition', empty = false) => reason === 'repetition'
    ? 'Your previous reply was cut off because it kept repeating the same text. Answer concisely.'
    : empty
      ? 'Your previous reply used the whole output limit without any answer or tool call, probably on reasoning. Reason briefly, then act: call a tool or answer. Write long files in several smaller edits.'
      : 'Your previous reply was cut off at the output limit. Answer concisely; put long content in files with tools.',
  toolCallCut: (name: string) =>
    `Tool not executed: the reply reached the output limit before the arguments for ${name} were complete. Write long content in several smaller edits.`,
  echoWithheld: '(reply withheld: it only repeated runtime phase data)',
  echoFeedback: 'Your previous reply only repeated the runtime phase data or control JSON. Answer the user in plain text, or call tools first.',
  loadToolDescription: (listing: string) =>
    `Load a tool listed here before its first use; it is offered with its full parameters from your next step.\n${listing}`,
  loadToolName: 'Exact tool name from the list.',
  loadToolUnknown: (name: string) => `No deferred tool named ${name}. Use a name from the load_tool list.`,
  loadedTool: (name: string, description: string, schema: string) =>
    `Loaded ${name}; call it from your next step.\n${description}\nParameters: ${schema}`,
  implementationNeedsTools: 'This task changes the workspace, but no tool has run yet. Use tools to make and check the change before answering.',
  draftSuperseded: (kind: 'answer' | 'verdict') => kind === 'answer'
    ? '[Earlier draft answer, superseded by a later one.]' : '[Earlier verdict, superseded.]',
  skillSuperseded: (callId: string) => `[Skill loaded again later with the same content (tool call ${callId}); use that result.]`,
  analysisNeedsTools: 'This task asks about the workspace, but no tool has run yet. Read the relevant files or search with tools, then answer from what they return.',
  preparationFallback:
    'The model could not produce a valid task contract; continuing with a default contract that verifies the answer against the request.',
  retryingControlReply:
    'The model returned an empty or invalid control reply; retrying with a correction.',
} as const

/** Messages of the command, readonly-file and write-content guards. */
export const GUARD_MESSAGES = {
  protectedFile: (name: string) => `"${name}" is a protected file and cannot be written or deleted`,
  protectedExtension: (ext: string) =>
    `Files with extension "${ext}" are protected because they may contain credentials`,
  blockedCommand: (command: string) => `Command blocked for safety: "${command}"`,
  recursiveDelete: 'Recursive delete — this permanently removes files and cannot be undone',
  hardReset: 'git reset --hard will discard all uncommitted changes',
  forcePush: 'git push --force can overwrite history on the remote',
  dropTable: 'DROP TABLE permanently deletes all rows in the table',
  truncateTable: 'TRUNCATE TABLE removes all rows in the table',
  npmPublish: 'This will publish the package to the public npm registry',
  prismaReset: 'Prisma migrate reset will wipe the entire database',
  processExitWarning: 'Code calls process.exit() with a non-zero exit code',
  evalWarning: 'Code contains eval(), which carries a security risk',
  childProcessWarning: 'Code imports child_process — confirm this is necessary',
} as const
