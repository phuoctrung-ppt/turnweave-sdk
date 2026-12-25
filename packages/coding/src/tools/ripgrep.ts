import { execFile } from 'node:child_process'
import { rgPath } from '@vscode/ripgrep'
import { MESSAGES as MSG } from '../messages/tools.ts'
import { ToolFailure, type Target, type Workspace } from '../workspace/workspace-paths.ts'

/** Far more than is ever shown. What goes beyond it is not read. */
const MAX_BUFFER = 8 * 1024 * 1024

/** Runs ripgrep below a place in the workspace. It obeys .gitignore and does not follow links. */
export async function ripgrep(
  args: readonly string[],
  { path }: Target,
  { root }: Workspace,
  signal: AbortSignal,
): Promise<{ lines: string[]; complete: boolean }> {
  signal.throwIfAborted()
  const all = [
    // Settings of the user of this machine must not change what a tool does.
    '--no-config',
    '--color',
    'never',
    '--hidden',
    '--no-require-git',
    '--glob',
    '!.git',
    '--glob',
    '!node_modules',
    ...args,
    '--',
    `./${path}`,
  ]
  return new Promise((resolve, reject) => {
    execFile(rgPath, all, { cwd: root, signal, maxBuffer: MAX_BUFFER, encoding: 'utf8' }, (error, stdout) => {
      if (signal.aborted) return reject(signal.reason)
      const code = (error as { code?: unknown } | null)?.code
      const complete = code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
      const lines = stdout.split('\n')
      // The last line is empty, or cut in the middle.
      lines.pop()
      // 1: nothing found. 2: some files could not be read, which does not spoil the others.
      if (error && complete && code !== 1 && !(code === 2 && lines.length)) {
        return reject(typeof code === 'number' ? new ToolFailure(MSG.searchFailed) : error)
      }
      resolve({ lines: lines.map(line => line.replace(/^\.\//, '')), complete })
    })
  })
}
