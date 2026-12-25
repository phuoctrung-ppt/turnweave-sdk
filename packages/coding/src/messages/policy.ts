/**
 * Policy engine decisions. Parameterized messages are functions.
 */
export const POLICY_MESSAGES = {
  unknownEffect: (toolName: string) =>
    `Tool ${toolName} has an unknown effect and its permission cannot be evaluated`,
  pathOutsideWorkspace: (path: string, root: string) =>
    `Path "${path}" is outside the workspace: ${root}`,
  planModeReadOnly: (toolName: string, effect: string) =>
    `Plan mode only allows read tools; ${toolName} has effect "${effect}"`,
  requiresApproval: (toolName: string, effect: string) => `${toolName} has effect "${effect}"`,
  deniedByRule: (rule: string) => `Denied by permission rule "${rule}"`,
  deniedByGuard: 'Denied by safety guard',
  autoRule: (rule: string) => `allow rule "${rule}"`,
  autoReadOnlyCommand: 'read-only command',
  autoEdits: 'autoApprove: edits',
  rootNotFound: (target: string) => `Could not find a root directory for ${target}`,
} as const
