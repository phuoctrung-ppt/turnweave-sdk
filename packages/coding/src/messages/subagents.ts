/**
 * Subagent definitions, task packets and spawn tool text. Parameterized
 * messages are functions.
 */
export const SUBAGENT_MESSAGES = {
  explorerDescription:
    'Survey the codebase, find files/symbols and summarize; read-only, no edits.',
  plannerDescription:
    'Produce a read-only plan with acceptance criteria; no file edits.',
  implementerDescription:
    'Make code changes and run checks; permissions are a subset of the parent.',
  reviewerDescription:
    'Review changes read-only and report findings with risks.',
  duplicateAgent: (name: string) => `Duplicate agent name: ${name}`,

  taskGoal: (task: string) => `Goal: ${task}`,
  taskConstraints: 'Constraints:',
  taskFiles: (files: string) => `Related files: ${files}`,
  taskArtifacts: (artifacts: string) => `Related artifacts: ${artifacts}`,
  taskContext: (context: string) => `Context: ${context}`,
  taskInstruction:
    'Work within the granted scope and return a summary, changed files, test evidence and unresolved issues.',

  spawnDescription:
    'Spawn a background subagent. Returns an id immediately; the result is delivered automatically when it finishes, so continue your main work.',
  spawnTypeDescription: 'Agent type: explorer, planner, implementer, reviewer',
  spawnTaskDescription: 'Task goal',
  sendDescription:
    'Send another message to a finished subagent so it continues in the background. The result is delivered automatically when it finishes.',
  waitDescription:
    'Check the current status or result of a subagent immediately. Does not wait; the result is delivered automatically when it finishes.',
  cancelDescription: 'Cancel a running subagent.',
  listDescription: 'List running/finished subagents.',
  noSubagents: '(no subagents)',
} as const
