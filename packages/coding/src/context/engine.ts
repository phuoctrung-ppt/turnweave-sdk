import { createHash } from 'crypto'
import { existsSync, readFileSync, realpathSync, statSync } from 'fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path'
import type { ModelMessage, ToolCall } from '../contracts/model.js'
import { loadProjectInstructions, type ProjectInstruction } from '../prompts/project-instructions.js'
import { AGENT_MESSAGES } from '../messages/agent.js'
import { parseEditResultHash, parseFileReadHeader } from '../messages/tools.js'
import type { ContextPlan, ContextReadRecord } from './types.js'
import { parseWorkingSummary } from '../sessions/summary.js'

const MAX_HINT_CHARS = 1999
const FILE_MUTATIONS = new Set(['write_file', 'str_replace', 'apply_patch', 'delete_file'])

export class ContextEngine {
  private readonly reads = new Map<string, ContextReadRecord>()
  private readonly stale = new Set<string>()
  /** Directories a tool worked in; their scoped instructions apply, but a directory is never read again. */
  private readonly directories = new Set<string>()
  private readonly workspaceRoot: string

  constructor(workspaceRoot: string) {
    this.workspaceRoot = realpathSync(resolve(workspaceRoot))
  }

  /** Use one workspace-relative key for absolute, relative, and symlink aliases. */
  private canonicalPath(path: string): string | undefined {
    let ancestor = resolve(this.workspaceRoot, path)
    const missing: string[] = []
    while (!existsSync(ancestor)) {
      const parent = dirname(ancestor)
      if (parent === ancestor) return undefined
      missing.unshift(basename(ancestor))
      ancestor = parent
    }
    const target = join(realpathSync(ancestor), ...missing)
    const key = relative(this.workspaceRoot, target)
    if (isAbsolute(key) || key === '..' || key.startsWith(`..${sep}`)) return undefined
    return key || '.'
  }

  recordRead(path: string, sha256?: string, range?: { offset: number; limit: number }): void {
    const key = this.canonicalPath(path)
    if (key === undefined) return
    this.reads.set(key, { path: key, sha256, range: range ? { ...range } : undefined })
    this.stale.delete(key)
  }

  /** The tool header describes the bytes actually read, avoiding a second disk-read race. */
  recordReadResult(path: string, output: string): void {
    const header = parseFileReadHeader(output)
    if (!header) return
    const { start, end, total, sha256 } = header
    if (start < 1 || end < start || end > total) return
    this.recordRead(path, sha256, { offset: start, limit: end - start + 1 })
  }

  /**
   * A non-read tool touched this path. A directory stands for a tool that may have changed any
   * file in it or elsewhere (a shell command), so only files whose content really changed go stale.
   */
  markStale(path: string): void {
    const key = this.canonicalPath(path)
    if (key === undefined) return
    if (!statSync(resolve(this.workspaceRoot, key), { throwIfNoEntry: false })?.isDirectory()) {
      this.stale.add(key)
      return
    }
    this.directories.add(key)
    this.refresh()
  }

  /** The file was deleted: there is nothing left to read again. */
  forget(path: string): void {
    const key = this.canonicalPath(path)
    if (key === undefined) return
    this.reads.delete(key)
    this.stale.delete(key)
  }

  /** Compare every known file with the disk. */
  private refresh(): void {
    for (const key of new Set([...this.reads.keys(), ...this.stale])) {
      const full = resolve(this.workspaceRoot, key)
      if (!existsSync(full)) {
        this.forget(key)
        continue
      }
      const known = this.reads.get(key)?.sha256
      if (known === undefined) continue
      try {
        // Same decoding as read_file, whose header the known hash comes from.
        if (createHash('sha256').update(readFileSync(full, 'utf-8')).digest('hex') !== known) this.stale.add(key)
      } catch {
        this.stale.add(key)
      }
    }
  }

  clearStale(path?: string): void {
    if (path === undefined) this.stale.clear()
    else {
      const key = this.canonicalPath(path)
      if (key !== undefined) this.stale.delete(key)
    }
  }

  reset(): void {
    this.reads.clear()
    this.stale.clear()
    this.directories.clear()
  }

  /** Rebuild only observed successful file operations, never unexecuted tool calls. */
  restore(history: readonly ModelMessage[]): void {
    this.reset()
    const pending = new Map<string, ToolCall>()
    for (const message of history) {
      if (message.role === 'user') {
        const summary = parseWorkingSummary(message.content)
        if (summary) {
          for (const file of summary.files) {
            if (file.edited) this.markStale(file.path)
            else if (file.hash) this.recordRead(file.path, file.hash)
          }
        }
      }
      if (message.role === 'assistant') {
        for (const call of message.toolCalls ?? []) pending.set(call.id, call)
      }
      if (message.role !== 'tool') continue
      const call = pending.get(message.toolCallId)
      pending.delete(message.toolCallId)
      if (!call || call.name !== message.toolName) continue
      const path = call.arguments.path
      if (typeof path !== 'string') continue
      if (message.toolCompletionUnknown && FILE_MUTATIONS.has(call.name)) {
        this.markStale(path)
        continue
      }
      if (message.toolSuccess === false || message.content.startsWith(AGENT_MESSAGES.toolErrorPrefix)) continue
      if (call.name === 'read_file') this.recordReadResult(path, message.content)
      else if (FILE_MUTATIONS.has(call.name)) {
        const legacySuccess = call.name === 'write_file' ? message.content.startsWith(`Đã ghi file: ${path}`)
          : call.name === 'delete_file' ? message.content === `Đã xóa: ${path}`
          : call.name === 'str_replace' ? message.content === `Đã thay thế thành công trong ${path}`
          : /^Đã áp dụng \d+ thay thế trong /.test(message.content) && message.content.endsWith(` trong ${path}`)
        const hash = message.toolSuccess === true ? parseEditResultHash(message.content) : undefined
        if (hash) this.recordRead(path, hash)
        else if (call.name === 'delete_file' && (message.toolSuccess === true || legacySuccess)) this.forget(path)
        else if (message.toolSuccess === true || legacySuccess) this.markStale(path)
      }
    }
  }

  staleFiles(): string[] {
    return [...this.stale]
  }

  readRecords(): ContextReadRecord[] {
    return [...this.reads.values()].map(record => ({ ...record, range: record.range ? { ...record.range } : undefined }))
  }

  relatedSymbols(_query: string): string[] {
    return []
  }

  async scopedInstructions(targetPath: string): Promise<ProjectInstruction[]> {
    const key = this.canonicalPath(targetPath)
    if (key === undefined) return []
    const absolute = resolve(this.workspaceRoot, key)
    const scopeDir = existsSync(absolute) && statSync(absolute).isDirectory() ? absolute : dirname(absolute)
    return loadProjectInstructions(this.workspaceRoot, scopeDir)
  }

  async contextPlan(targetPath?: string): Promise<ContextPlan> {
    const targets = targetPath ? [targetPath] : [...new Set([...this.reads.keys(), ...this.stale, ...this.directories])]
    const instructions = new Map<string, ProjectInstruction>()
    for (const target of targets) {
      for (const instruction of await this.scopedInstructions(target)) instructions.set(instruction.path, instruction)
    }
    return { reads: this.readRecords(), stale: this.staleFiles(), instructions: [...instructions.values()] }
  }

  /** Request-only hint; the caller must not append it to persistent conversation history. */
  async formatHint(targetPath?: string): Promise<string> {
    const plan = await this.contextPlan(targetPath)
    // The system prompt already carries the root AGENTS.md (see Agent.buildSystemPrompt).
    const rootAgents = join(this.workspaceRoot, 'AGENTS.md')
    plan.instructions = plan.instructions.filter(instruction => resolve(instruction.path) !== rootAgents)
    if (plan.stale.length === 0 && plan.instructions.length === 0) return ''
    const trim = (text: string, budget: number): string => text.length <= budget
      ? text : `${text.slice(0, Math.max(0, budget - 12))} [truncated]`
    const lines = ['[Context plan]']
    if (plan.stale.length > 0) lines.push(trim(`Stale files: ${plan.stale.join(', ')}. Read again before editing.`, 500))
    if (plan.instructions.length > 0) {
      const remaining = MAX_HINT_CHARS - lines.join('\n').length - plan.instructions.length
      const perInstruction = Math.max(0, Math.floor(remaining / plan.instructions.length))
      for (const instruction of plan.instructions) {
        lines.push(trim(`Scoped instruction ${relative(this.workspaceRoot, instruction.path)}:\n${instruction.content}`, perInstruction))
      }
    }
    return trim(lines.join('\n'), MAX_HINT_CHARS)
  }
}
