import { toolSignatureHash, type TurnProgress } from './progress.js'
import { interruptible } from './interruptible.js'
import { LoopInterrupted } from './loop-machine.js'
import type { MessageHistory } from './message-history.js'
import { recordToolSignature, type LoopState, type LoopStopReason } from './loop-state.js'
import type { LoopLimits } from './loop-guard.js'
import type { ImageRef, ModelMessage, ToolCall } from '../contracts/model.js'
import type { AgentOptions, ToolOutcome } from './types.js'
import { toolConcurrency, type ToolRegistry } from '../tools/registry.js'
import { AGENT_MESSAGES } from '../messages/agent.js'
import { IMAGE_MESSAGES } from '../messages/images.js'
import { imageTokens } from '../images/format.js'
import type { AgentEvent } from './events.js'
import { parseEditResultHash } from '../messages/tools.js'

export interface ToolBatchDeps {
  registry: ToolRegistry
  history: MessageHistory
  dispatch: (call: ToolCall, signal: AbortSignal) => Promise<ToolOutcome>
  options: Pick<AgentOptions, 'onEvent' | 'reserveTool' | 'contextEngine'>
}

/** The parts of the running turn a batch reads and updates. */
export interface ToolBatch {
  state: LoopState
  limits: Required<LoopLimits>
  progress: Pick<TurnProgress, 'observe'>
  signal: AbortSignal
  timedOut: () => boolean
  /** Stop reason from the loop machine (abort, deadline, hard limits). */
  check: () => LoopStopReason | undefined
  /** Emit a progress line per call; used when the model gave no text of its own. */
  announce: boolean
  /** Pair a withdrawn call with this outcome instead of dispatching it. */
  reject?: (call: ToolCall) => ToolOutcome | undefined
  /** The assistant message requesting `calls`; appended inside the pairing guarantee. */
  assistant?: ModelMessage
  /** Runs after the assistant message is appended, before any call; a throw still pairs every call. */
  before?: () => void
}

/**
 * Runs the tool calls of one model reply. Calls run in model order; consecutive
 * concurrency-safe calls share a batch. Every call gets a paired result in
 * history, committed in model order, even when the run stops part way.
 */
export class ToolBatchRunner {
  constructor(private readonly deps: ToolBatchDeps) {}

  /** Returns the stop reason when the batch ended the run. */
  async run(batch: ToolBatch, calls: ToolCall[]): Promise<LoopStopReason | undefined> {
    const { state, limits, progress } = batch
    const outcomes: Array<ToolOutcome | undefined> = new Array(calls.length)
    let stopped: LoopStopReason | undefined
    let cursor = 0
    try {
      if (batch.assistant) this.deps.history.append(batch.assistant)
      batch.before?.()
      while (cursor < calls.length && !stopped) {
        const group: number[] = []
        // Never run more calls in parallel than the remaining error budget allows.
        const remainingErrors = limits.maxConsecutiveErrors - state.consecutiveErrors
        const safe = this.isConcurrencySafe(calls[cursor])
        do {
          const reason = batch.check()
          if (reason) { stopped = reason; break }
          await this.reserve(batch, calls[cursor])
          group.push(cursor++)
        } while (safe && group.length < remainingErrors && cursor < calls.length && this.isConcurrencySafe(calls[cursor]))
        const results = await Promise.allSettled(group.map(async index => { outcomes[index] = await this.execute(batch, calls[index]) }))
        results.forEach((result, offset) => {
          const index = group[offset]
          const call = calls[index]
          if (result.status === 'rejected') {
            outcomes[index] = { success: false, content: `Tool failed: ${String(result.reason)}` }
            this.emitResult(call, outcomes[index]!)
          }
          const outcome = outcomes[index]
          state.consecutiveErrors = outcome?.success ? 0 : state.consecutiveErrors + 1
          if (outcome && !outcome.replayed) progress.observe(call, this.deps.registry.get(call.name)?.effect, outcome)
          if (state.consecutiveErrors >= limits.maxConsecutiveErrors) stopped ??= 'max_consecutive_errors'
        })
        stopped ??= batch.check()
      }
    } finally {
      stopped ??= batch.signal.aborted ? (batch.timedOut() ? 'timeout' : 'aborted') : undefined
      const notExecuted: Array<[ToolCall, ToolOutcome]> = []
      // Commit every pairing before any callback runs: a throwing event handler must not leave unpaired calls.
      calls.forEach((call, index) => {
        const outcome = outcomes[index] ?? { success: false, content: `Tool not executed: ${stopped ?? 'aborted'}` }
        if (!outcomes[index]) notExecuted.push([call, outcome])
        this.deps.history.append({ role: 'tool', content: outcome.content, toolCallId: call.id, toolName: call.name, toolSuccess: outcome.success,
          ...(outcome.completionUnknown && { toolCompletionUnknown: true }) })
      })
      // Servers want every tool result right after the calls, so all images of the batch follow in one message.
      const shown = calls.flatMap((call, index) => (outcomes[index]?.images ?? []).map(image => ({ image, source: call.name.startsWith('mcp__') ? 'mcp' as const : 'tool' as const })))
      if (shown.length) {
        const images = shown.map(item => item.image)
        this.deps.history.append({ role: 'user', internal: true, retrievalQuery: '', content: IMAGE_MESSAGES.fromTools(images), images })
      }
      for (const { image, source } of shown) this.deps.options.onEvent?.(imageAttached(image, source))
      // A call that never ran touched nothing the context engine tracks; only report it.
      for (const [call, outcome] of notExecuted) this.emitResult(call, outcome)
    }
    return stopped
  }

  private async reserve(batch: ToolBatch, call: ToolCall): Promise<void> {
    const { onEvent, reserveTool } = this.deps.options
    batch.state.toolCallCount++
    recordToolSignature(batch.state, toolSignatureHash(call))
    if (batch.announce) onEvent?.({ type: 'progress', message: announce(call) })
    onEvent?.({ type: 'tool-call', call })
    await reserveTool?.(call)
  }

  private async execute(batch: ToolBatch, call: ToolCall): Promise<ToolOutcome> {
    let outcome: ToolOutcome
    try {
      // Calls absent from the offered specs are paired without dispatch; they still count against the hard guards.
      outcome = batch.reject?.(call) ?? await interruptible(this.deps.dispatch(call, batch.signal), batch.signal)
    } catch (error) {
      if (!batch.signal.aborted && !(error instanceof LoopInterrupted)) throw error
      outcome = { success: false, completionUnknown: true, content: `Tool interrupted: ${batch.timedOut() ? 'timeout' : 'aborted'}; completion unknown` }
    }
    // Emit completion immediately; history is committed in model order.
    this.emitResult(call, outcome)
    // A known failure changed nothing the context engine tracks.
    if (outcome.success || outcome.completionUnknown) this.recordContext(call, outcome)
    return outcome
  }

  private isConcurrencySafe(call: ToolCall): boolean {
    return toolConcurrency(this.deps.registry.get(call.name)) === 'safe'
  }

  private emitResult(call: ToolCall, outcome: ToolOutcome): void {
    this.deps.options.onEvent?.({ type: 'tool-result', toolCallId: call.id, toolName: call.name, content: outcome.content, success: outcome.success })
  }

  /**
   * Keep the context engine's view of files current. Successful reads are cached;
   * anything a non-read tool may have touched is stale, unless the result was a
   * replay of history that never touched the workspace.
   */
  private recordContext(call: ToolCall, outcome: ToolOutcome): void {
    const engine = this.deps.options.contextEngine
    if (!engine || outcome.replayed) return
    if (outcome.success && call.name === 'read_file' && typeof call.arguments.path === 'string') {
      engine.recordReadResult(call.arguments.path, outcome.content)
      return
    }
    // An edit that reports the file's new hash leaves it known, not stale: the
    // model already has the content it wrote and the hash for the next edit.
    const hash = outcome.success && !outcome.completionUnknown && typeof call.arguments.path === 'string'
      ? parseEditResultHash(outcome.content) : undefined
    if (hash) {
      engine.recordRead(call.arguments.path as string, hash)
      return
    }
    if (outcome.success && call.name === 'delete_file' && typeof call.arguments.path === 'string') {
      engine.forget(call.arguments.path)
      return
    }
    const tool = this.deps.registry.get(call.name)
    if (tool && tool.effect !== 'read') for (const path of tool.paths?.(call.arguments) ?? []) engine.markStale(path)
  }
}

export function imageAttached(image: ImageRef, source: Extract<AgentEvent, { type: 'image-attached' }>['source']): AgentEvent {
  return { type: 'image-attached', name: image.name, width: image.width, height: image.height, tokens: imageTokens(image), source }
}

function announce(call: ToolCall): string {
  return ['spawn_agent', 'spawn_subagent', 'spawn'].includes(call.name)
    ? AGENT_MESSAGES.delegatingToSubagent(String(call.arguments.type ?? ''), String(call.arguments.task ?? ''))
    : AGENT_MESSAGES.usingTool(call.name)
}
