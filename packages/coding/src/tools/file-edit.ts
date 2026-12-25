import { randomUUID } from 'crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'fs'
import { basename, dirname, join, relative, resolve } from 'path'
import { readonlyGuard, writeContentGuard } from '../policy/guards.js'
import { FILE_EDIT_MESSAGES as MSG, FILE_EDIT_TOOL_DESCRIPTIONS as DESC } from '../messages/tools.js'
import { failure, invalidInput, sha256 } from './file-read.js'
import type { ToolDefinition, ToolError, ToolExecution } from './registry.js'

interface Snapshot {
  exists: boolean
  content: string
  hash: string | null
}

type Failure = Extract<ToolExecution, { ok: false }>

interface WriteFileInput {
  path: string
  content: string
  expected_sha256?: string
}

interface DeleteFileInput {
  path: string
  expected_sha256?: string
}

interface StrReplaceInput {
  path: string
  old_str: string
  new_str: string
  expected_sha256?: string
}

interface ApplyPatchInput {
  path: string
  base_sha256: string
  edits: Array<{ old_str: string; new_str: string }>
}

function denied(message: string): Failure {
  return { ok: false, error: { code: 'denied', message } }
}

function conflict(message: string): Failure {
  return { ok: false, error: { code: 'conflict', message } }
}

function isSymlink(fullPath: string): boolean {
  try {
    return lstatSync(fullPath).isSymbolicLink()
  } catch {
    return false
  }
}

function entryExists(fullPath: string): boolean {
  try {
    lstatSync(fullPath)
    return true
  } catch {
    return false
  }
}

function takeSnapshot(fullPath: string): Snapshot {
  if (!existsSync(fullPath)) return { exists: false, content: '', hash: null }
  const content = readFileSync(fullPath, 'utf-8')
  return { exists: true, content, hash: sha256(content) }
}

function sameSnapshot(a: Snapshot, b: Snapshot): boolean {
  return a.exists === b.exists && a.hash === b.hash
}

function protectedPath(path: string): Failure | null {
  const guard = readonlyGuard(path)
  return guard.allowed ? null : denied(guard.reason ?? MSG.protectedFileFallback(path))
}

interface Prepared {
  fullPath: string
  canonical: string
  before: Snapshot
}

// Canonical destination path: resolve symlinks in the nearest existing ancestor,
// then re-append the missing segments verbatim. lstat is used so a dangling
// symlink still counts as existing and makes realpath fail instead of being skipped.
function canonicalPath(fullPath: string): string {
  const missing: string[] = [basename(fullPath)]
  let current = dirname(fullPath)
  while (!entryExists(current) && dirname(current) !== current) {
    missing.unshift(basename(current))
    current = dirname(current)
  }
  return join(realpathSync(current), ...missing)
}

// Validate before reading content for an edit: protected paths (including the
// canonical path), symlinks and the expected hash.
function prepare(
  root: string,
  path: string,
  options: { mustExist: boolean; requireHashIfExists?: boolean; expectedSha256?: string; knownHashes?: Map<string, string> },
): Prepared | Failure {
  const protectedCheck = protectedPath(path)
  if (protectedCheck) return protectedCheck

  const fullPath = resolve(root, path)
  if (isSymlink(fullPath)) return denied(MSG.noSymlinkWrite(path))

  const canonical = canonicalPath(fullPath)
  const canonicalCheck = protectedPath(relative(realpathSync(root), canonical))
  if (canonicalCheck) return canonicalCheck

  const before = takeSnapshot(fullPath)
  if (options.mustExist && !before.exists) return failure(MSG.fileMissing(path))

  // A file still as this agent last read or wrote it cannot hold changes the agent has not seen.
  if (options.requireHashIfExists && before.exists && options.expectedSha256 === undefined
    && options.knownHashes?.get(fullPath) !== before.hash) {
    return invalidInput(MSG.fileExistsNeedsHash(path))
  }

  if (options.expectedSha256 !== undefined && before.hash !== options.expectedSha256) {
    return conflict(MSG.fileChangedExpectedHash(path))
  }

  return { fullPath, canonical, before }
}

function isFailure(value: Prepared | Failure): value is Failure {
  return 'ok' in value
}

// Re-check state immediately before writing; a changed parent directory also conflicts.
function assertUnchanged(prepared: Prepared, path: string): ToolError | null {
  const { fullPath, canonical, before } = prepared
  if (isSymlink(fullPath)) return { code: 'denied', message: MSG.noSymlinkWrite(path) }
  if (canonicalPath(fullPath) !== canonical) {
    return { code: 'conflict', message: MSG.parentChanged(path) }
  }
  if (!sameSnapshot(takeSnapshot(fullPath), before)) {
    return { code: 'conflict', message: MSG.fileChangedAfterRead(path) }
  }
  return null
}

// Edit results show the edited lines with a little context, so the model can
// check its edit without reading the file again.
const SNIPPET_CONTEXT = 2
const SNIPPET_MAX_LINES = 40
const SNIPPET_LINE_CHARS = 200

/** A span of the current content written by an edit, as [start, end) offsets. */
interface Region { start: number; end: number }

/** Moves earlier regions to where a later replacement leaves them, then adds its own. */
function trackRegion(regions: Region[], index: number, oldLength: number, newLength: number): Region[] {
  const delta = newLength - oldLength
  const moved = regions.map(region => region.start >= index + oldLength ? { start: region.start + delta, end: region.end + delta }
    : region.end <= index ? region
    : { start: Math.min(region.start, index), end: Math.max(region.end + delta, index + newLength) })
  return [...moved, { start: index, end: index + newLength }]
}

function editedLines(content: string, regions: Region[]): string {
  const lines = content.split('\n')
  if (content.endsWith('\n')) lines.pop()
  const lineAt = (offset: number) => content.slice(0, offset).split('\n').length - 1
  const shown = new Set<number>()
  for (const { start, end } of regions) {
    const first = lineAt(start)
    const last = end > start ? lineAt(end - 1) : first
    for (let line = Math.max(0, first - SNIPPET_CONTEXT); line <= Math.min(lines.length - 1, last + SNIPPET_CONTEXT); line++) shown.add(line)
  }
  const ordered = [...shown].sort((a, b) => a - b)
  const out: string[] = []
  ordered.slice(0, SNIPPET_MAX_LINES).forEach((line, i) => {
    if (i > 0 && line !== ordered[i - 1] + 1) out.push('...')
    const text = lines[line]
    out.push(`${line + 1}\t${text.length > SNIPPET_LINE_CHARS ? `${text.slice(0, SNIPPET_LINE_CHARS)}...` : text}`)
  })
  if (ordered.length > SNIPPET_MAX_LINES) out.push(MSG.moreEditedLines(ordered.length - SNIPPET_MAX_LINES))
  return out.length ? `\n${out.join('\n')}` : ''
}

function replaceOnce(content: string, oldStr: string, newStr: string): { content: string; index: number } | Failure {
  const index = content.indexOf(oldStr)
  if (index === -1) {
    return failure(MSG.oldTextNotFound)
  }
  // Count overlapping matches too (for example "aa" in "aaa"), not only non-overlapping ones.
  if (content.indexOf(oldStr, index + 1) !== -1) {
    return failure(MSG.oldTextNotUnique)
  }
  return { content: content.slice(0, index) + newStr + content.slice(index + oldStr.length), index }
}

const writeFileTool: ToolDefinition = {
  name: 'write_file',
  description: DESC.writeFile,
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: DESC.path },
      content: { type: 'string', description: DESC.content },
      expected_sha256: { type: 'string', description: DESC.expectedSha256Write },
    },
    required: ['path', 'content'],
    additionalProperties: false,
  },
  effect: 'write',
  mutation: 'paths',
  paths: input => [(input as WriteFileInput).path],
  async execute(input, context): Promise<ToolExecution> {
    const { path, content, expected_sha256 } = input as WriteFileInput
    const root = context.policy.workspaceRoot
    const prepared = prepare(root, path, {
      mustExist: false,
      requireHashIfExists: true,
      expectedSha256: expected_sha256,
      knownHashes: context.knownHashes,
    })
    if (isFailure(prepared)) return prepared

    const err = writeIfUnchanged(prepared, path, content)
    if (err) return { ok: false, error: err }

    const hash = sha256(content)
    context.knownHashes?.set(prepared.fullPath, hash)
    const warning = writeContentGuard(content).warning
    return { ok: true, output: MSG.wroteFile(path, hash, warning) }
  },
}

const deleteFileTool: ToolDefinition = {
  name: 'delete_file',
  description: DESC.deleteFile,
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: DESC.path },
      expected_sha256: { type: 'string', description: DESC.expectedSha256Required },
    },
    required: ['path'],
    additionalProperties: false,
  },
  effect: 'write',
  mutation: 'paths',
  paths: input => [(input as DeleteFileInput).path],
  async execute(input, context): Promise<ToolExecution> {
    const { path, expected_sha256 } = input as DeleteFileInput
    const prepared = prepare(context.policy.workspaceRoot, path, {
      mustExist: true,
      requireHashIfExists: true,
      expectedSha256: expected_sha256,
      knownHashes: context.knownHashes,
    })
    if (isFailure(prepared)) return prepared

    const err = assertUnchanged(prepared, path)
    if (err) return { ok: false, error: err }

    try {
      unlinkSync(prepared.fullPath)
    } catch (caught) {
      return failure(String(caught))
    }
    context.knownHashes?.delete(prepared.fullPath)
    return { ok: true, output: MSG.deletedFile(path) }
  },
}

const strReplaceTool: ToolDefinition = {
  name: 'str_replace',
  description: DESC.strReplace,
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: DESC.editPath },
      old_str: { type: 'string', description: DESC.oldStr },
      new_str: { type: 'string', description: DESC.newStr },
      expected_sha256: { type: 'string', description: DESC.expectedSha256Optional },
    },
    required: ['path', 'old_str', 'new_str'],
    additionalProperties: false,
  },
  effect: 'write',
  mutation: 'paths',
  paths: input => [(input as StrReplaceInput).path],
  async execute(input, context): Promise<ToolExecution> {
    const { path, old_str, new_str, expected_sha256 } = input as StrReplaceInput
    if (old_str === '') return invalidInput(MSG.oldStrEmpty)

    const prepared = prepare(context.policy.workspaceRoot, path, {
      mustExist: true,
      expectedSha256: expected_sha256,
    })
    if (isFailure(prepared)) return prepared

    const replaced = replaceOnce(prepared.before.content, old_str, new_str)
    if ('ok' in replaced) return replaced

    const err = writeIfUnchanged(prepared, path, replaced.content)
    if (err) return { ok: false, error: err }
    const regions = trackRegion([], replaced.index, old_str.length, new_str.length)
    const hash = sha256(replaced.content)
    context.knownHashes?.set(prepared.fullPath, hash)
    return { ok: true, output: MSG.replacedText(path, hash) + editedLines(replaced.content, regions) }
  },
}

const applyPatchTool: ToolDefinition = {
  name: 'apply_patch',
  description: DESC.applyPatch,
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: DESC.editPath },
      base_sha256: { type: 'string', description: DESC.baseSha256 },
      edits: {
        type: 'array',
        description: DESC.edits,
        items: {
          type: 'object',
          properties: {
            old_str: { type: 'string', description: DESC.patchOldStr },
            new_str: { type: 'string', description: DESC.patchNewStr },
          },
          required: ['old_str', 'new_str'],
          additionalProperties: false,
        },
      },
    },
    required: ['path', 'base_sha256', 'edits'],
    additionalProperties: false,
  },
  effect: 'write',
  mutation: 'paths',
  paths: input => [(input as ApplyPatchInput).path],
  async execute(input, context): Promise<ToolExecution> {
    const { path, base_sha256, edits } = input as ApplyPatchInput
    if (!Array.isArray(edits) || edits.length === 0) return invalidInput(MSG.editsEmpty)
    if (edits.some(edit => edit.old_str === '')) return invalidInput(MSG.oldStrEmpty)

    const prepared = prepare(context.policy.workspaceRoot, path, {
      mustExist: true,
      expectedSha256: base_sha256,
    })
    if (isFailure(prepared)) return prepared

    let content = prepared.before.content
    let regions: Region[] = []
    for (const [index, edit] of edits.entries()) {
      const replaced = replaceOnce(content, edit.old_str, edit.new_str)
      if ('ok' in replaced) {
        return { ok: false, error: { code: replaced.error.code, message: MSG.replacementFailed(index + 1, replaced.error.message) } }
      }
      content = replaced.content
      regions = trackRegion(regions, replaced.index, edit.old_str.length, edit.new_str.length)
    }

    const err = writeIfUnchanged(prepared, path, content)
    if (err) return { ok: false, error: err }
    const hash = sha256(content)
    context.knownHashes?.set(prepared.fullPath, hash)
    return { ok: true, output: MSG.appliedEdits(edits.length, path, hash) + editedLines(content, regions) }
  },
}

// Write through a temporary file in the same directory, then rename, so a
// partial write is never left behind. Re-check state immediately before rename
// to narrow the overwrite window; there is no file lock, so a small window remains.
function writeIfUnchanged(prepared: Prepared, path: string, content: string): ToolError | null {
  const err = assertUnchanged(prepared, path)
  if (err) return err

  const { fullPath } = prepared
  const tmpPath = join(dirname(fullPath), `.${basename(fullPath)}.${randomUUID()}.tmp`)
  try {
    mkdirSync(dirname(fullPath), { recursive: true })
    writeFileSync(tmpPath, content, { encoding: 'utf-8', flag: 'wx' })
    if (prepared.before.exists) chmodSync(tmpPath, statSync(fullPath).mode & 0o7777)

    const late = assertUnchanged(prepared, path)
    if (late) {
      removeQuietly(tmpPath)
      return late
    }
    renameSync(tmpPath, fullPath)
    return null
  } catch (caught) {
    removeQuietly(tmpPath)
    return { code: 'execution_failed', message: MSG.writeFailed(path, String(caught)) }
  }
}

function removeQuietly(path: string): void {
  if (existsSync(path)) unlinkSync(path)
}

export const fileEditTools: ToolDefinition[] = [writeFileTool, deleteFileTool, strReplaceTool, applyPatchTool]
