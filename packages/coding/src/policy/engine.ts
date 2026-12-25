import { POLICY_MESSAGES as MSG } from '../messages/policy.js'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path'
import { lstatSync, realpathSync } from 'fs'
import { minimatch } from 'minimatch'
import { commandGuard, readonlyGuard } from './guards.js'
import { anySegmentMatches, isReadOnlyCommand, matchesCommandPattern } from './command-rules.js'

export type ToolEffect = 'read' | 'write' | 'execute' | 'external'

export type PolicyMode = 'normal' | 'plan'

/** `off`: ask for every non-read action. `edits`: auto-approve file edits inside the workspace. */
export type AutoApproveMode = 'off' | 'edits'

/**
 * Auto-approve gates. Rules are `tool` or `tool:pattern`:
 * - `run_command:npm test` matches that exact command; `run_command:git log *` adds any arguments.
 * - `write_file:src/**` matches workspace-relative paths with minimatch.
 */
export interface PermissionRules {
  autoApprove?: AutoApproveMode
  /** Auto-approve a fixed list of read-only commands (ls, cat, rg, git status/diff/log, ...). */
  readOnlyCommands?: boolean
  allow?: readonly string[]
  deny?: readonly string[]
}

export type PolicyDecision =
  | { action: 'allow'; /** Set when a non-read action was allowed by an auto-approve gate. */ auto?: string }
  | { action: 'ask'; reason: string }
  | { action: 'deny'; reason: string }

export interface PolicyRequest {
  toolName: string
  effect: string
  paths: string[]
  /** Tool arguments; needed to match command rules. */
  input?: Record<string, unknown>
}

export interface PolicyOptions {
  mode: PolicyMode
  workspaceRoot: string
  permissions?: PermissionRules
}

const KNOWN_EFFECTS: ReadonlySet<string> = new Set<ToolEffect>(['read', 'write', 'execute', 'external'])

/** File-edit tools that `autoApprove: "edits"` covers. Deletes and third-party write tools still ask. */
const AUTO_EDIT_TOOLS: ReadonlySet<string> = new Set(['write_file', 'str_replace', 'apply_patch'])

interface ParsedRule { tool: string; pattern?: string; source: string }

export class PolicyEngine {
  readonly mode: PolicyMode
  readonly workspaceRoot: string
  readonly permissions: Readonly<PermissionRules>
  private readonly allowRules: ParsedRule[]
  private readonly denyRules: ParsedRule[]

  constructor(options: PolicyOptions) {
    this.mode = options.mode
    this.workspaceRoot = resolve(options.workspaceRoot)
    this.permissions = { ...options.permissions }
    this.allowRules = (options.permissions?.allow ?? []).map(parseRule)
    this.denyRules = (options.permissions?.deny ?? []).map(parseRule)
  }

  /** Same rules with another mode (used when switching plan/normal). */
  withMode(mode: PolicyMode): PolicyEngine {
    return new PolicyEngine({ mode, workspaceRoot: this.workspaceRoot, permissions: this.permissions })
  }

  /**
   * Order matters and is deny-first: unknown effect, workspace boundary, plan
   * mode, deny rules and safety guards all run before any auto-approve gate.
   */
  evaluate(request: PolicyRequest): PolicyDecision {
    const { toolName, effect, paths } = request

    if (!KNOWN_EFFECTS.has(effect)) {
      return { action: 'deny', reason: MSG.unknownEffect(toolName) }
    }

    for (const path of paths) {
      if (!isInsideWorkspace(this.workspaceRoot, path)) {
        return { action: 'deny', reason: MSG.pathOutsideWorkspace(path, this.workspaceRoot) }
      }
    }

    if (effect === 'read') return { action: 'allow' }

    if (this.mode === 'plan') {
      return { action: 'deny', reason: MSG.planModeReadOnly(toolName, effect) }
    }

    const command = toolName === 'run_command' && typeof request.input?.command === 'string' ? request.input.command : undefined
    const relativePaths = paths.map(path => this.relativePath(path))

    const denied = this.denyRules.find(rule => this.matches(rule, toolName, command, relativePaths, 'any'))
    if (denied) return { action: 'deny', reason: MSG.deniedByRule(denied.source) }

    // Guards: a blocked action is denied outright, and a warned one is never auto-approved.
    let guarded = false
    if (command !== undefined) {
      const guard = commandGuard(command)
      if (!guard.allowed) return { action: 'deny', reason: guard.reason ?? MSG.deniedByGuard }
      guarded = guard.warning !== undefined
    }
    if (effect === 'write') {
      for (const path of relativePaths) {
        const guard = readonlyGuard(path)
        if (!guard.allowed) return { action: 'deny', reason: guard.reason ?? MSG.deniedByGuard }
      }
    }

    const ask: PolicyDecision = { action: 'ask', reason: MSG.requiresApproval(toolName, effect) }
    if (guarded) return ask

    const allowed = this.allowRules.find(rule => this.matches(rule, toolName, command, relativePaths, 'all'))
    if (allowed) return { action: 'allow', auto: MSG.autoRule(allowed.source) }

    if (command !== undefined && this.permissions.readOnlyCommands && isReadOnlyCommand(command)) {
      return { action: 'allow', auto: MSG.autoReadOnlyCommand }
    }

    if (this.permissions.autoApprove === 'edits' && effect === 'write' && AUTO_EDIT_TOOLS.has(toolName) && paths.length > 0) {
      return { action: 'allow', auto: MSG.autoEdits }
    }

    return ask
  }

  private matches(rule: ParsedRule, toolName: string, command: string | undefined, paths: string[], mode: 'any' | 'all'): boolean {
    if (rule.tool !== '*' && rule.tool !== toolName) return false
    if (rule.pattern === undefined) return true
    if (command !== undefined) {
      return mode === 'any' ? anySegmentMatches(rule.pattern, command) : matchesCommandPattern(rule.pattern, command)
    }
    if (paths.length === 0) return false
    const test = (path: string) => minimatch(path, rule.pattern!, { dot: true })
    return mode === 'any' ? paths.some(test) : paths.every(test)
  }

  private relativePath(path: string): string {
    return relative(this.workspaceRoot, resolve(this.workspaceRoot, path)).split(sep).join('/') || '.'
  }
}

function parseRule(source: string): ParsedRule {
  const index = source.indexOf(':')
  if (index < 0) return { tool: source.trim(), source }
  return { tool: source.slice(0, index).trim(), pattern: source.slice(index + 1).trim(), source }
}

export function isInsideWorkspace(workspaceRoot: string, inputPath: string): boolean {
  try {
    const root = realpathSync(resolve(workspaceRoot))
    const target = realpathWithMissingTail(resolve(root, inputPath))
    const rel = relative(root, target)
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  } catch {
    return false
  }
}

// Resolve symlinks on the deepest existing ancestor so a path that does not exist
// yet (new file) is still checked against its real location. Dangling symlinks
// fail here because realpathSync throws on them.
function realpathWithMissingTail(target: string): string {
  const missing: string[] = []
  let current = target

  for (;;) {
    try {
      lstatSync(current)
      break
    } catch {
      const parent = dirname(current)
      if (parent === current) throw new Error(MSG.rootNotFound(target))
      missing.unshift(basename(current))
      current = parent
    }
  }

  return join(realpathSync(current), ...missing)
}
