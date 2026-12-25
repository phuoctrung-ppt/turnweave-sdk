import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import type { ModelMessage } from '../contracts/model.js'
import { AGENT_MESSAGES } from '../messages/agent.js'
import { MAX_READ_BYTES, sha256 } from '../tools/file-read.js'

export interface AttachmentLimits { files: number; bytesPerFile: number; totalBytes: number }
export const ATTACHMENT_LIMITS: AttachmentLimits = { files: 3, bytesPerFile: 8192, totalBytes: 24576 }

const EDIT_TOOLS = new Set(['write_file', 'str_replace', 'apply_patch'])

/** The longest start of `bytes` within `limit` that does not cut a UTF-8 character. */
function wholeCharacters(bytes: Buffer, limit: number): Buffer {
  let end = Math.min(limit, bytes.length)
  if (end < bytes.length) while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--
  return bytes.subarray(0, end)
}

/** Paths changed by successful edits, most recent first, each once. */
export function editedPaths(removed: readonly ModelMessage[]): string[] {
  const ok = new Set(removed.flatMap(message => message.role === 'tool' && message.toolSuccess !== false ? [message.toolCallId] : []))
  const paths: string[] = []
  for (const message of removed) {
    if (message.role !== 'assistant') continue
    for (const call of message.toolCalls ?? []) {
      const path = call.arguments.path
      if (!EDIT_TOOLS.has(call.name) || typeof path !== 'string' || !ok.has(call.id)) continue
      const at = paths.indexOf(path)
      if (at >= 0) paths.splice(at, 1)
      paths.push(path)
    }
  }
  return paths.reverse()
}

/**
 * Current content of files whose edits a compaction removes, so the model can keep
 * editing them without reading them again. Skips anything that is not a regular,
 * text file inside the root.
 */
export function renderRecentFiles(root: string, paths: readonly string[], limits: AttachmentLimits = ATTACHMENT_LIMITS): string {
  let realRoot: string
  try { realRoot = realpathSync(root) } catch { return '' }
  const parts: string[] = []
  let used = 0
  for (const path of paths) {
    if (parts.length >= limits.files || used >= limits.totalBytes) break
    const full = resolve(realRoot, path)
    const inside = relative(realRoot, full)
    if (!inside || inside.startsWith('..') || isAbsolute(inside)) continue
    let bytes: Buffer
    try {
      const stat = lstatSync(full)
      if (!stat.isFile() || stat.size > MAX_READ_BYTES) continue
      // A symlinked parent directory could still lead outside the root.
      const real = relative(realRoot, realpathSync(full))
      if (real.startsWith('..') || isAbsolute(real)) continue
      bytes = readFileSync(full)
    } catch { continue }
    if (bytes.subarray(0, 8192).includes(0)) continue
    const shown = wholeCharacters(bytes, Math.min(limits.bytesPerFile, limits.totalBytes - used))
    used += shown.length
    // Over the decoded text, as the edit tools compute it.
    const hash = sha256(bytes.toString('utf8'))
    parts.push(`=== ${path} (sha256 ${hash}) ===\n${shown.toString('utf8')}${shown.length < bytes.length ? AGENT_MESSAGES.recentFileTruncated : ''}`)
  }
  return parts.length ? [AGENT_MESSAGES.recentFilesHeader, ...parts].join('\n') : ''
}
