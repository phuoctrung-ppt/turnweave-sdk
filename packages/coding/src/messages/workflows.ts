/**
 * Workflow descriptions, dispatcher errors and the prompt fragments sent to the
 * model. Parameterized messages are functions.
 */
export const WORKFLOW_MESSAGES = {
  planDescription: 'Read-only investigation that produces a plan and acceptance criteria',
  implementDescription: 'Execute tasks from the plan and keep them linked to verification evidence',
  missingArguments: (name: string, example: string) =>
    `/${name} requires arguments. Example: /${name} ${example}`,
  skillLoadFailed: (qualifiedName: string, message: string) =>
    `Could not load skill ${qualifiedName}: ${message}`,
  missingTaskId: 'A task ID such as T15 is required to link the plan and verification evidence. Example: /implement T15',
  exampleArgs: {
    plan: 'add caching to the API',
    implement: 'T15',
  } as Record<string, string>,
} as const

export const WORKFLOW_PROMPT = {
  knownHeader: (name: string) => `=== Workflow: /${name} ===`,
  directSkillHeader: (name: string) => `=== Skill: /${name} (direct invocation) ===`,
  skillLine: (name: string, permission: string) => `Skill: ${name} (${permission})`,
  permissionReadOnly: 'read-only',
  permissionApproval: 'per tool approval',
  policyMode: (mode: string) => `Policy mode: ${mode}`,
  inputData: '## Input data',
  argsJson: (args: string) => `args_json: ${JSON.stringify(args)}`,
  runtimeConstraints: '## Runtime constraints',
  directSkillConstraints: [
    '- The skill body above is fully loaded; there is no need to call search_skills or load_skill for this skill.',
    '- Use read tools to investigate the code when needed, then answer the user directly in text.',
  ],
  planConstraints: [
    '- Use read tools only; every write/execute/external tool is denied by policy.',
    '- Do not switch to /implement on your own. Finish with a plan containing tasks, files, acceptance criteria and verification commands.',
    '- State assumptions, risks and anything you could not investigate.',
  ],
  taskLink: '## Task link',
  taskLine: (id: string) => `- Task: ${id}`,
  planLine: (ref: string) => `- Plan: ${ref}`,
  recordedEvidence: '### Recorded verification results',
  noEvidence: '- No verification results have been recorded for this task yet.',
  implementConstraints: [
    '- Before calling a tool, briefly write the plan and acceptance criteria in text.',
    '- After each tool result, write a short review; if it failed, state the error and the next step.',
    '- Do not end a turn with only a tool call; always include a text answer.',
    '- Only mark the task complete when real verification output succeeded.',
    '- If there is no evidence yet, say "not verified" instead of claiming completion.',
    '- Keep the task ID in the final report and list the commands/exit codes used.',
  ],
} as const
