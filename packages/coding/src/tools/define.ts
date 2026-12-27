import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { ConfigError, type Tool, type ToolResult, type Verdict } from '@turnweave/gateway'
import { CONFIG } from '../messages/config.ts'
import { MESSAGES as MSG } from '../messages/tools.ts'
import type { Answer, WorkspaceOptions } from '../config/options.ts'
import { ToolFailure, Workspace } from '../workspace/workspace-paths.ts'

export const MAX_FILE_BYTES = 10 * 1024 * 1024

export type OpenWorkspace<C> = (context: C) => Promise<Workspace>

export function openWorkspace<C>({ workspaceRoot, allowSecretFiles = false }: WorkspaceOptions<C>): OpenWorkspace<C> {
  if (typeof workspaceRoot === 'function') return async context => Workspace.open(await workspaceRoot(context), allowSecretFiles)
  // Later the process may work in another directory.
  const root = resolve(workspaceRoot)
  if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) throw new ConfigError(CONFIG.noWorkspace(root))
  return () => Workspace.open(root, allowSecretFiles)
}

export function toolMaker<C, E extends Tool<C>['effect']>(effect: E, open: OpenWorkspace<C>) {
  return (
    name: string,
    description: string,
    properties: Record<string, object>,
    required: string[],
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the schema has checked it
    run: (input: Record<string, any>, workspace: Workspace, signal: AbortSignal) => Promise<ToolResult>,
  ): Tool<C> & { effect: E } => ({
    name,
    description,
    effect,
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
    async execute(input, context, signal) {
      const workspace = await open(context)
      try {
        return await run(input, workspace, signal)
      } catch (error) {
        // Anything else is for the host, since it may tell how the machine is set up.
        if (error instanceof ToolFailure) return { content: error.message, isError: true }
        throw error
      }
    },
  })
}

export type MakeTool<C, E extends Tool<C>['effect']> = ReturnType<typeof toolMaker<C, E>>

export const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

/**
 * The model gets the beginning of a hash, and gives that much of it back. Models get long ones wrong: a file that nobody had touched then
 * looked changed. This is enough to notice a change by accident, and before writing the tools compare the whole hash.
 */
export const HASH_CHARS = 12
export const shortHash = (sha256: string) => sha256.slice(0, HASH_CHARS)
export const isState = (sha256: string, expected: unknown) =>
  typeof expected === 'string' && expected.length >= HASH_CHARS && sha256.startsWith(expected)

export async function readText(full: string, path: string): Promise<Buffer> {
  const info = await stat(full)
  if (!info.isFile()) throw new ToolFailure(MSG.notAFile(path))
  if (info.size > MAX_FILE_BYTES) throw new ToolFailure(MSG.tooLarge(path, Math.round(info.size / 1024 / 1024)))
  const bytes = await readFile(full).catch(() => {
    throw new ToolFailure(MSG.unreadable(path))
  })
  if (bytes.subarray(0, 8_000).includes(0)) throw new ToolFailure(MSG.binary(path))
  return bytes
}

/** Anything but a clear yes is a no. */
export function verdict(answer: Answer, refused: string): Verdict {
  if (answer === true) return 'allow'
  return { deny: answer && typeof answer.deny === 'string' ? answer.deny : refused }
}
