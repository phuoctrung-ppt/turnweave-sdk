import type { Tool } from '@turnweave/gateway'
import { readFile, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { sha256, type Written } from './workspace/checkpoints.js'
import { captureShell } from './workspace/shellCheckpoint.js'
import { codingAgent } from './profile.js'
import { isSecretFile } from './workspace/workspace-paths.js'
import type { PermissionRules } from './policy/permissions.js'
export interface ChangeObserver {
  executing?(): void
  ran?(): void
  wrote?(change: Written): void
}
/** Tells the watcher what is needed to undo a change. */
export function recordChanges<C extends ChangeObserver | undefined>(
  tool: Tool<C>,
  root: string,
  allowed: (path: string) => Promise<boolean>,
): Tool<C> {
  if (tool.name === 'run_command')
    return {
      ...tool,
      async execute(input, watcher, signal, meta) {
        await watcher?.executing?.()
        const finish = watcher?.wrote ? await captureShell(root, allowed, signal).catch(() => undefined) : undefined
        signal.throwIfAborted()
        await watcher?.ran?.()
        signal.throwIfAborted()
        try {
          return await tool.execute(input, watcher, signal, meta)
        } finally {
          if (finish && watcher?.wrote) await finish(watcher.wrote)
        }
      },
    }
  if (tool.name !== 'edit_file' && tool.name !== 'write_file') return tool
  return {
    ...tool,
    async execute(input, watcher, signal, meta) {
      // The tool refuses a file that is not in this state, so this is what it replaces. Without a state it creates the file.
      await watcher?.executing?.()
      const before =
        input.expected_sha256 === undefined
          ? undefined
          : await readFile(resolve(root, String(input.path))).catch(() => undefined)
      signal.throwIfAborted()
      const result = await tool.execute(input, watcher, signal, meta)
      const data = (typeof result === 'object' ? result.data : undefined) as
        { path: string; created: boolean; sha256: string } | undefined
      if (data && (data.created || (before && sha256(before) === input.expected_sha256)))
        await watcher?.wrote?.({
          full: join(await realpath(root), data.path),
          path: data.path,
          before,
          after: data.sha256,
        })
      return result
    },
  }
}

/** Whether a file may go to the model: not a secret one, nor one that a rule keeps from being read. */
export function mayRead(permissions: PermissionRules = {}, root = process.cwd(), extensionNames: string[] = []) {
  const { tools, authorize } = codingAgent({
    workspaceRoot: root,
    parallelReads: extensionNames.includes('read_files'),
    extensionNames,
    permissions,
  })
  const tool = tools.find(({ name }) => name === 'read_file')!
  return async (path: string) => {
    if (isSecretFile(path)) return false
    const call = { id: 'read', name: tool.name, arguments: { path } }
    const { signal } = new AbortController()
    return (await authorize(call, tool, undefined, signal)) === 'allow'
  }
}
