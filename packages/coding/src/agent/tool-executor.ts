import { dispatchTool } from '../tools/dispatcher.js'
import type { ToolCall } from '../contracts/model.js'
import type { ToolRegistry, ToolContext, ToolDefinition } from '../tools/registry.js'
import type { PolicyEngine } from '../policy/engine.js'
import type { AgentOptions, ToolOutcome } from './types.js'
import { issueExecutePermit } from '../tools/execute-permit.js'
import { WorkspaceEvidenceTracker, type WorkspaceSnapshot } from '../workspace/evidence-tracker.js'
import { checkCommandKey } from './check-command.js'
import type { TurnProgress } from './progress.js'
import type { LoopController } from './loop-controller.js'
import { realpathSync } from 'fs'
import { relative, resolve } from 'path'
import { AGENT_MESSAGES } from '../messages/agent.js'
import { RECHECK_ID, RECHECK_OUTPUT_BYTES, type LastCheck } from './active-turn.js'
import { splitFilteredCheck } from '../verification/command-eligibility.js'

export type { ToolOutcome }

/** The parts of the active turn that tool dispatch reads and records evidence into. */
export interface ExecutorTurn {
  id: string
  requestId: string
  state: { name: string }
  workspace?: WorkspaceSnapshot
  readPaths?: Set<string>
  generation: number
  lastCheck?: LastCheck
  controller: Pick<LoopController, 'recordMutation' | 'getRevision' | 'recordCheck' | 'recordObservation' | 'requiresStrictEvidence'>
  progress: Pick<TurnProgress, 'reserveCheck' | 'recordCheckResult'>
}

export interface ToolExecutorDeps {
  registry: ToolRegistry
  /** Current policy; a getter so a mode switch applies to the next dispatch. */
  getPolicy: () => PolicyEngine
  options: Pick<AgentOptions, 'approveToolCall' | 'onEvent' | 'onMutation' | 'imageStore' | 'canViewImages'>
  sessionId: string
  /** Active turn; dispatch fails closed when there is none. */
  getTurn: () => ExecutorTurn | undefined
  checkpoint?: () => Promise<void>
  /** Shared tracker; its content cache makes repeated snapshots cheap. */
  tracker: () => WorkspaceEvidenceTracker
}

/**
 * Paths changed outside the agent between two snapshots that can stale this turn's evidence.
 * Strict turns count every change. A read-only turn counts only files it read: an unrelated edit
 * elsewhere in the repository does not invalidate an answer built from other files.
 */
export function relevantExternalChanges(turn: Pick<ExecutorTurn, 'readPaths' | 'controller'>, before: WorkspaceSnapshot, after: WorkspaceSnapshot): string[] {
  const changed = WorkspaceEvidenceTracker.changedPaths(before, after)
  if (!turn.readPaths || turn.controller.requiresStrictEvidence()) return changed
  return changed.filter(path => turn.readPaths!.has(path))
}

export function canViewImages(options: Pick<AgentOptions, 'imageStore' | 'canViewImages'>): boolean {
  return !!options.imageStore && (options.canViewImages?.() ?? true)
}

export class ToolExecutor {
  /** sha256 of each file as this session's agent last read or wrote it. */
  private readonly knownHashes = new Map<string, string>()

  constructor(private readonly deps: ToolExecutorDeps) {}

  async dispatch(call: ToolCall, signal: AbortSignal): Promise<ToolOutcome> {
    const turn = this.deps.getTurn()
    // Without an active turn there is nowhere to record mutations or checks, so
    // the completion verifier would never learn about this call. Refuse it.
    if (!turn) return { success: false, content: AGENT_MESSAGES.toolFailed('denied', AGENT_MESSAGES.noActiveTurn) }
    const { options, registry, sessionId } = this.deps
    const policy = this.deps.getPolicy()
    const tracker = this.deps.tracker()

    const generation = turn.generation
    // A tool that ignored cancellation may finish after its run ended; its evidence belongs to no run.
    const live = () => turn.generation === generation
    const executeContext = { taskId: turn.id, requestId: turn.requestId, get phase() { return turn.state.name } }
    const permit = issueExecutePermit(executeContext, call.id)
    let dispatched: WorkspaceSnapshot | undefined
    let before: WorkspaceSnapshot | undefined
    let revision = -1
    let startedAt = 0
    let checkScope: string | undefined
    // A read cannot change the workspace; changes seen around it were made by someone else.
    let readOnlyCall = false
    try { checkScope = realpathSync(resolve(tracker.rootPath, typeof call.arguments.cwd === 'string' ? call.arguments.cwd : '.')) } catch { /* Failed cwd cannot certify inputs. */ }
    const command = call.name === 'run_command' && typeof call.arguments.command === 'string' ? call.arguments.command : undefined
    const isRecognizedCheck = !!command && checkScope === tracker.rootPath && checkCommandKey(command) !== undefined
    let exited = false
    let cut = false
    const isRecheck = call.id.startsWith(RECHECK_ID)
    const context: ToolContext = {
      sessionId,
      agentId: 'main',
      policy,
      // Deny by default: an embedder that wires no approver must not get unattended writes or commands.
      approve: ({ call: pending }) => options.approveToolCall?.(pending, signal) ?? Promise.resolve(false),
      onAutoApprove: rule => options.onEvent?.({ type: 'progress', message: AGENT_MESSAGES.autoApproved(call.name, rule) }),
      signal,
      onExited: info => { exited = true; cut = info?.truncated === true },
      maxOutputBytes: isRecheck ? RECHECK_OUTPUT_BYTES : undefined,
      onMutation: options.onMutation,
      executePermit: permit,
      executeContext,
      knownHashes: this.knownHashes,
      imageStore: canViewImages(options) ? options.imageStore : undefined,
      onDispatch: async (tool: ToolDefinition) => {
        if (!live()) throw new Error(AGENT_MESSAGES.noActiveTurn)
        const current = tracker.snapshot()
        if (turn.workspace && relevantExternalChanges(turn, turn.workspace, current).length) turn.controller.recordMutation(false)
        const checkDecision = turn.progress.reserveCheck(call, current, turn.controller.getRevision())
        if (checkDecision.kind === 'blocked') throw new Error(checkDecision.message)
        if (checkDecision.kind === 'replay') {
          const historicalContent = `[Loop recovery] Replayed historical result; this call was not executed. Source status: ${checkDecision.success ? 'PASSED' : 'FAILED'} (source tool call ${checkDecision.sourceToolCallId}). This does not certify current external state. Use this result and continue rather than repeating the same check.\n\n${checkDecision.content}`
          return { type: 'replay' as const, success: checkDecision.success, content: historicalContent }
        }
        dispatched = current
        readOnlyCall = tool.effect === 'read' && !tool.mutation
        turn.workspace = dispatched
        if ((tool.effect !== 'read' || tool.mutation) && !isRecognizedCheck) turn.controller.recordMutation(tool.effect === 'write')
        if (isRecognizedCheck) {
          before = current
          revision = turn.controller.getRevision()
          startedAt = Date.now()
        }
        await this.deps.checkpoint?.()
      },
    }
    const result = await dispatchTool(registry, call, context)
    if (result.replayed) {
      return {
        success: result.ok,
        content: result.ok ? result.output : result.error.message,
        replayed: true,
      }
    }
    if (!live()) return { success: false, completionUnknown: true, content: 'Tool finished after its run ended; completion unknown' }
    const after = dispatched && tracker.snapshot()
    if (dispatched && after) {
      if (!WorkspaceEvidenceTracker.differs(dispatched, after)) { /* unchanged */ }
      else if (!readOnlyCall) turn.controller.recordMutation(true, WorkspaceEvidenceTracker.changedPaths(dispatched, after))
      else if (relevantExternalChanges(turn, dispatched, after).length) turn.controller.recordMutation(false)
      turn.workspace = after
    }
    if (signal.aborted) return { success: false, completionUnknown: true, content: 'Tool interrupted; completion unknown' }
    let resultContent = result.ok ? result.output : AGENT_MESSAGES.toolFailed(result.error.code, result.error.message)
    // `dispatched` is set only once the call passed the repeat check, so blocked and replayed calls never get here.
    const timedOut = !result.ok && result.error.code === 'timeout'
    if (dispatched && isRecheck && command) {
      const note = timedOut ? AGENT_MESSAGES.recheckTimedOutNote : cut ? AGENT_MESSAGES.recheckCutNote : AGENT_MESSAGES.recheckNote
      resultContent = `${note(command)}\n${resultContent}`
    }
    if (dispatched && isRecognizedCheck && command) {
      // A hanging check would cost its full timeout after every edit, so a timeout ends rechecking.
      if (timedOut) turn.lastCheck = undefined
      // Only a process that exited has a status; cancellation, spawn failure or an early error says nothing about the code.
      // A check that changed the workspace itself (snapshots, --fix) is not repeated unattended.
      else if (exited) turn.lastCheck = before && after && WorkspaceEvidenceTracker.differs(before, after) ? undefined
        : { command: splitFilteredCheck(command)?.check ?? command, passed: result.ok, durationMs: Date.now() - startedAt, revision: turn.controller.getRevision() }
    }
    if (before && after && command && revision === turn.controller.getRevision() && !WorkspaceEvidenceTracker.differs(before, after)) {
      turn.controller.recordCheck({ id: call.id, toolCallId: call.id, command, scope: tracker.rootPath, revision, success: result.ok, startedAt, completedAt: Date.now() })
      // A cut recheck would replay shortened output as the check's result; leave room for one real run.
      if (!(isRecheck && cut)) turn.progress.recordCheckResult(call, before, revision, call.id, { success: result.ok, content: resultContent })
    } else if (result.ok) {
      turn.controller.recordObservation(call.id, tracker.rootPath)
      if (call.name === 'read_file' && typeof call.arguments.path === 'string') turn.readPaths?.add(relative(tracker.rootPath, resolve(tracker.rootPath, call.arguments.path)))
    }
    return { success: result.ok, content: resultContent, ...(result.ok && result.images?.length && { images: result.images }) }
  }
}
