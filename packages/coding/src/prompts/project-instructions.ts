import { open } from 'node:fs/promises'
import { PROJECT } from '../messages/prompts.ts'
import { ToolFailure, Workspace } from '../workspace/workspace-paths.ts'

export interface ProjectInstructions {
  /** `AGENTS.md`, or `CLAUDE.md` when there is no other. */
  path: string
  content: string
  /** The file is longer, and only its beginning is used. */
  cut: boolean
}

const FILES = ['AGENTS.md', 'CLAUDE.md']
/** It is sent with every request. */
const MAX_BYTES = 32 * 1024

/** What the project says to agents, from the root of the workspace. A link that leads out of the workspace does not count. */
export async function loadProjectInstructions(workspaceRoot: string): Promise<ProjectInstructions | undefined> {
  const workspace = await Workspace.open(workspaceRoot, false)
  for (const path of FILES) {
    try {
      const file = await open((await workspace.locate(path)).full)
      try {
        const { bytesRead, buffer } = await file.read(Buffer.alloc(MAX_BYTES + 1), 0, MAX_BYTES + 1, 0)
        const cut = bytesRead > MAX_BYTES
        // The cut may go through a character.
        const content = buffer
          .toString('utf8', 0, Math.min(bytesRead, MAX_BYTES))
          .replace(cut ? /\uFFFD$/ : /^$/, '')
          .trim()
        if (content) return { path, content, cut }
      } finally {
        await file.close()
      }
    } catch (error) {
      // Missing, a directory, unreadable or somewhere else: the project gives no instructions there.
      if (!(error instanceof ToolFailure) && !(error as NodeJS.ErrnoException).code) throw error
    }
  }
  return undefined
}

export function projectPrompt({ path, content, cut }: ProjectInstructions): string {
  return `${PROJECT.intro(path)}\n\n<project_instructions>\n${content}\n</project_instructions>${cut ? `\n${PROJECT.cut(path)}` : ''}`
}
