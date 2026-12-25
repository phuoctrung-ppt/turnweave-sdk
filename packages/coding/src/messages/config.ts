/** For the host, when it sets the tools up. */
export const CONFIG = {
  noWorkspace: (path: string) => `workspaceRoot is not a directory: ${path}`,
  noShell: 'commandTools needs /bin/sh and does not work on Windows',
  outputBytes: (least: number) => `maxOutputBytes must be a whole number of at least ${least}`,
} as const
