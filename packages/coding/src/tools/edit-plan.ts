import { constants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { MAX_FILE_BYTES, hash, isState, readText } from './define.ts'
import { unifiedDiff } from './diff.ts'
import { MESSAGES as MSG } from '../messages/tools.ts'
import { ToolFailure, type Workspace } from '../workspace/workspace-paths.ts'
import type { FileChange } from './file-edit.ts'

interface Edit {
  old_text: string
  new_text: string
  replace_all?: boolean
}

export interface Plan extends FileChange {
  full: string
  after: Buffer
  /** Of the file that the plan starts from. */
  sha256?: string
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the schema has checked it
export async function planEdit(input: Record<string, any>, workspace: Workspace): Promise<Plan> {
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
export async function planWrite(input: Record<string, any>, workspace: Workspace): Promise<Plan> {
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
