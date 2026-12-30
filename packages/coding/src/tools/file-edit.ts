import type { ClientTool, Tool, ToolCall, Verdict } from '@turnweave/gateway'
import { HASH_CHARS, openWorkspace, toolMaker, verdict } from './define.ts'
import type { Answer, WorkspaceOptions } from '../config/options.ts'
import { planEdit, planWrite, type Plan } from './edit-plan.ts'
import { write } from './edit-write.ts'
import { MESSAGES as MSG } from '../messages/tools.ts'
import { ToolFailure } from '../workspace/workspace-paths.ts'

/** What a call would do to a file. */
export interface FileChange {
  /** Relative to the workspace, after all links. */
  path: string
  created: boolean
  /** Unified diff, from the first `@@` on. The text comes from the model and the file, so escape it for where you show it. */
  diff: string
  added: number
  removed: number
}

export interface EditingToolsOptions<C> extends WorkspaceOptions<C> {
  /**
   * Shows the change to the user and returns `true` only when they approve it, or `{ deny }` with a reason for the model. The signal aborts
   * when the turn is cancelled.
   */
  approve(change: FileChange, context: C, signal: AbortSignal): Answer | Promise<Answer>
}

export interface EditingTools<C> {
  /** `edit_file` and `write_file`. */
  tools: Tool<C>[]
  /**
   * For `authorize` of the gateway. Asks `approve` about every change of a file, lets tools with the effect `read` run, and refuses other
   * tools that write. For rules of your own, call it from yours.
   */
  authorize(call: ToolCall, tool: Readonly<Tool<C> | ClientTool>, context: C, signal: AbortSignal): Promise<Verdict>
}

/**
 * Tools that change files. A call names the state of the file that it starts from, so what the user approved is exactly what gets written:
 * when the file changes in between, nothing is.
 */
export function editingTools<C = unknown>(options: EditingToolsOptions<C>): EditingTools<C> {
  const { approve } = options
  const open = openWorkspace(options)
  const tool = toolMaker<C, 'write'>('write', open)
  const sha256 = { type: 'string', pattern: `^[0-9a-f]{${HASH_CHARS},64}$` }

  const tools = [
    tool(
      'edit_file',
      MSG.editDescription,
      {
        path: { type: 'string', minLength: 1, description: MSG.editPath },
        old_text: { type: 'string', minLength: 1, description: MSG.oldText },
        new_text: { type: 'string', description: MSG.newText },
        expected_sha256: { ...sha256, description: MSG.expected },
        replace_all: { type: 'boolean', description: MSG.replaceAll },
        edits: {
          type: 'array',
          minItems: 1,
          description: MSG.edits,
          items: {
            type: 'object',
            properties: {
              old_text: { type: 'string', minLength: 1, description: MSG.oldText },
              new_text: { type: 'string', description: MSG.newText },
              replace_all: { type: 'boolean', description: MSG.replaceAll },
            },
            required: ['old_text', 'new_text'],
            additionalProperties: false,
          },
        },
      },
      ['path', 'expected_sha256'],
      async (input, workspace, signal) => write(await planEdit(input, workspace), signal),
    ),

    tool(
      'write_file',
      MSG.writeDescription,
      {
        path: { type: 'string', minLength: 1, description: MSG.writePath },
        content: { type: 'string', description: MSG.content },
        expected_sha256: { ...sha256, description: MSG.expectedToReplace },
      },
      ['path', 'content'],
      async (input, workspace, signal) => write(await planWrite(input, workspace), signal),
    ),
  ]
  const plans = new Map([
    ['edit_file', planEdit],
    ['write_file', planWrite],
  ])

  return {
    tools,
    async authorize({ name, arguments: input }, { effect }, context, signal) {
      const plan = plans.get(name)
      if (!plan) return effect === 'read' ? 'allow' : { deny: MSG.needsUser }
      let change: Plan
      try {
        change = await plan(input, await open(context))
      } catch (error) {
        // Not left to the tool: by then the file may have changed so that the call works, and nobody was asked.
        if (error instanceof ToolFailure) return { deny: error.message }
        throw error
      }
      const { path, created, diff, added, removed } = change
      return verdict(await approve({ path, created, diff, added, removed }, context, signal), MSG.refused)
    },
  }
}
