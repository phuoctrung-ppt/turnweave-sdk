/** For the host, when it sets the tools up. */
export const CONFIG = {
  noWorkspace: (path: string) => `workspaceRoot is not a directory: ${path}`,
  noShell: 'commandTools needs /bin/sh and does not work on Windows',
  outputBytes: (least: number) => `maxOutputBytes must be a whole number of at least ${least}`,
} as const

export const RULE_CONFIG = {
  notText: 'A permission rule must be a text such as "run_command:npm test"',
  unknownTool: (rule: string, tools: string[]) => `Permission rule "${rule}" names no tool. There are: ${tools.join(', ')}`,
  noPattern: (rule: string) => `Permission rule "${rule}": only the tools of this package can have a pattern`,
  emptyPattern: (rule: string) => `Permission rule "${rule}" has an empty pattern`,
  sameName: (name: string) => `${name} is already a tool of the coding agent`,
  skillSource: (source: unknown) => `The source of a skill directory may only have letters, digits, "_" and "-", not ${JSON.stringify(source)}`,
  mode: (mode: unknown) => `mode must be "ask", "auto", "read-only" or "plan", not ${JSON.stringify(mode)}`,
} as const
