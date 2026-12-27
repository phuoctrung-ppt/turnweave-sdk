import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, chmod, mkdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { ClientTool, Tool, ToolCall, Verdict } from '@turnweave/gateway'
import { HASH_CHARS, MAX_FILE_BYTES, hash, isState, openWorkspace, readText, shortHash, toolMaker, verdict } from './define.ts'
import type { Answer, WorkspaceOptions } from '../config/options.ts'
import { unifiedDiff } from './diff.ts'
import { MESSAGES as MSG } from '../messages/tools.ts'
import { ToolFailure, type Workspace } from '../workspace/workspace-paths.ts'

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

interface Edit {
  old_text: string
  new_text: string
  replace_all?: boolean
}

interface Plan extends FileChange {
  full: string
  after: Buffer
  /** Of the file that the plan starts from. */
  sha256?: string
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

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the schema has checked it
async function planEdit(input: Record<string, any>, workspace: Workspace): Promise<Plan> {
  const { path: asked, expected_sha256: expected, edits, ...single } = input
  const complete = single.old_text !== undefined && single.new_text !== undefined
  if (edits ? Object.keys(single).length : !complete) throw new ToolFailure(MSG.editShape)
  const { full, path } = await workspace.locate(asked)
  const { text, sha256 } = await current(full, path, expected)
  const list: Edit[] = edits ?? [single]
  let after = text
  for (const [index, { old_text, new_text, replace_all }] of list.entries()) {
    const fail = (problem: string) => new ToolFailure(list.length > 1 ? MSG.inEdit(index + 1, problem) : problem)
    const pieces = after.split(likeFile(old_text, text))
    if (pieces.length === 1) throw fail(MSG.notFound(path))
    if (pieces.length > 2 && !replace_all) throw fail(MSG.ambiguous(path, pieces.length - 1))
    after = pieces.join(likeFile(new_text, text))
  }
  return plan(full, path, text, after, sha256)
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the schema has checked it
async function planWrite(input: Record<string, any>, workspace: Workspace): Promise<Plan> {
  const { full, path, exists } = await workspace.locateNew(input.path)
  const expected: string | undefined = input.expected_sha256
  if (!exists) {
    if (expected) throw new ToolFailure(MSG.gone(path))
    return plan(full, path, '', input.content)
  }
  if (!expected) throw new ToolFailure((await stat(full)).isFile() ? MSG.exists(path) : MSG.notAFile(path))
  const { text, sha256 } = await current(full, path, expected)
  return plan(full, path, text, likeFile(input.content, text), sha256)
}

async function current(full: string, path: string, expected: string): Promise<{ text: string; sha256: string }> {
  const bytes = await readText(full, path)
  const sha256 = hash(bytes)
  if (!isState(sha256, expected)) throw new ToolFailure(MSG.changedSince(path))
  const text = bytes.toString('utf8')
  if (!Buffer.from(text).equals(bytes)) throw new ToolFailure(MSG.notUtf8(path))
  // Replacing the file would get around its protection.
  await access(full, constants.W_OK).catch(() => {
    throw new ToolFailure(MSG.readOnly(path))
  })
  return { text, sha256 }
}

/** Models write \n. In a file whose lines all end with \r\n that would not match, or mix both. */
function likeFile(text: string, file: string): string {
  return /\r\n/.test(file) && !/(^|[^\r])\n/.test(file) ? text.replace(/\r?\n/g, '\r\n') : text
}

function plan(full: string, path: string, before: string, after: string, sha256?: string): Plan {
  if (sha256 && before === after) throw new ToolFailure(MSG.noChange(path))
  const bytes = Buffer.from(after)
  if (bytes.length > MAX_FILE_BYTES) throw new ToolFailure(MSG.resultTooLarge(path))
  const { text: diff, added, removed } = unifiedDiff(before, after)
  return { full, path, created: !sha256, diff, added, removed, after: bytes, sha256 }
}

async function write({ full, path, created, added, removed, after, sha256: before }: Plan, signal: AbortSignal) {
  signal.throwIfAborted()
  if (created) {
    await mkdir(dirname(full), { recursive: true }).catch(() => {
      throw new ToolFailure(MSG.notWritten(path))
    })
    // `wx` fails when the file has appeared in the meantime.
    await writeFile(full, after, { flag: 'wx' }).catch((error: NodeJS.ErrnoException) => {
      throw new ToolFailure(error.code === 'EEXIST' ? MSG.exists(path) : MSG.notWritten(path))
    })
  } else {
    // Whoever reads the file sees the old or the new content, never a part.
    const temporary = join(dirname(full), `.${randomUUID()}.tmp`)
    try {
      const { mode } = await stat(full)
      await writeFile(temporary, after, { flag: 'wx', mode: 0o600 })
      await chmod(temporary, mode & 0o777)
      if (hash(await readText(full, path)) !== before) throw new ToolFailure(MSG.changedSince(path))
      signal.throwIfAborted()
      await rename(temporary, full)
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {})
      if (error instanceof ToolFailure || signal.aborted) throw error
      throw new ToolFailure(MSG.notWritten(path))
    }
  }
  const sha256 = hash(after)
  return { content: MSG.written(path, created, added, removed, shortHash(sha256)), data: { path, created, added, removed, sha256 } }
}
