import type { ToolCall } from '../contracts/model.ts'
import { AGENT_MESSAGES as MSG } from '../messages/agent.ts'
import { validateInput } from '../tools/schema.ts'
import type { ClientTool, Tool, ToolHooks, ToolResult, Verdict } from '../tools/tool.ts'
import { abortable, timeLimit } from './abortable.ts'
import { operationKey, type OpenCall } from './run-state.ts'
import { toResult } from './tool-result.ts'

export interface ToolRun<C> {
  registry: ReadonlyMap<string, Tool<C> | ClientTool>
  hooks: ToolHooks<C>
  ctx: C
  signal: AbortSignal
  timeoutMs: number
  runId: string
  /** Saves the state before a tool that writes. Unset: the host does not want it. */
  checkpoint?(running: OpenCall): Promise<void>
}

/**
 * Takes one call to its result: check, `beforeTool`, check again, `authorize`, run, `afterTool`. The order is what makes it safe: whatever
 * runs has been authorized with exactly these arguments. Returns the call when it has to wait for someone, or with `hold` for its turn.
 * `wrote`: it ran after a checkpoint, which is out of date now. `finished`: the call as it ran, here or at the client, whether it succeeded or
 * not. `durationMs`: how long the tool itself took. Throws only when the turn is cancelled, or `checkpoint` or `onToolError` throws.
 * Nothing is waited for once the signal aborts.
 */
export async function runTool<C>(
  { registry, hooks, ctx, signal, timeoutMs, runId, checkpoint }: ToolRun<C>,
  step: OpenCall,
  hold: boolean,
): Promise<{ result: ToolResult; wrote?: boolean; finished?: ToolCall; durationMs?: number } | { open: OpenCall }> {
  const { id, name, arguments: requested, started, untouched } = step
  // Of one that was started nobody knows what it did.
  if (step.refused) return { result: step.refused, ...(started && { finished: { id, name, arguments: requested } }) }
  // Only the host can find out. Whatever is checked here would not change what has happened.
  if (step.reason === 'unknown-outcome') return { open: step }
  let wrote = false
  let durationMs: number | undefined
  let ran = !!started
  const refused = (content: string) => ({
    result: { content: started ? MSG.unknownOutcome(name, content) : content, isError: true },
    wrote,
    ...(ran && { finished: call }),
  })
  let call: ToolCall = structuredClone({ id, name, arguments: requested })
  const tool = registry.get(name)
  if (!tool) return refused(started ? '' : MSG.unknownTool(name))
  // Also when the turn goes on: the tool may be another one by now.
  const errors = validateInput(tool.inputSchema, requested)
  if (errors.length) return refused(started ? '' : MSG.invalidToolInput(name, errors))

  const { approved } = step
  let { answer } = step
  let saving = false
  let failure = MSG.toolFailed(name)
  const copy = () => structuredClone(call)
  const execute = async (run: Tool<C>['execute']) => {
    const meta = { callId: id, operationKey: await operationKey(runId, id) }
    const limit = timeLimit(timeoutMs, () => new DOMException(MSG.toolTimeout(name, timeoutMs), 'TimeoutError'), signal)
    try {
      return await abortable(run(copy().arguments, ctx, limit.signal, meta), limit.signal)
    } catch (error) {
      if (!limit.expired()) throw error
      // A tool that stops at its signal may do so with an error of its own.
      failure = MSG.toolTimedOut(name)
      throw limit.signal.reason
    } finally {
      limit.clear()
    }
  }
  try {
    // Not a second time: what was approved is what runs.
    const change = untouched ? await abortable(hooks.beforeTool?.(copy(), ctx, signal), signal) : undefined
    signal.throwIfAborted()
    if (change && 'output' in change) answer = toResult(name, change.output)
    else if (change) {
      call = { ...call, arguments: structuredClone(change.arguments) }
      const wrong = validateInput(tool.inputSchema, call.arguments)
      // The host wrote these, so the model could not correct them.
      if (wrong.length) throw new TypeError(MSG.invalidChange(name, wrong))
    }

    const verdict = checked(name, hooks.authorize ? await abortable(hooks.authorize(copy(), tool, ctx, signal), signal) : 'allow')
    signal.throwIfAborted()
    if (typeof verdict === 'object') return refused(started ? verdict.deny : MSG.denied(name, verdict.deny))
    const open: OpenCall = { ...copy(), ...(approved && { approved }), ...(answer && { answer }), ...(started && { started }) }
    if (verdict === 'ask' && !approved) return { open: { ...open, reason: 'approval' } }
    if (!answer) {
      if (!tool.execute) return { open: { ...open, reason: 'client-tool' } }
      if (hold) return { open }
      if (checkpoint && tool.effect === 'write') {
        saving = true
        await abortable(checkpoint({ ...open, reason: 'unknown-outcome', started: true }), signal)
        signal.throwIfAborted()
        saving = false
        wrote = true
      }
      ran = true
      const since = performance.now()
      answer = toResult(name, await execute(tool.execute))
      durationMs = Math.round(performance.now() - since)
      signal.throwIfAborted()
    }
    if (hooks.afterTool) {
      answer = toResult(name, await abortable(hooks.afterTool(copy(), { ...answer }, ctx, signal), signal))
      signal.throwIfAborted()
    }
    return { result: answer, wrote, finished: call, durationMs }
  } catch (error) {
    signal.throwIfAborted()
    // Without its checkpoint the host could not tell later what has run, so nothing may.
    if (saving) throw error
    hooks.onToolError?.(error, copy(), ctx)
    return refused(failure)
  }
}

/** Anything that is no clear answer is a mistake of the host, and never a yes. */
function checked(name: string, verdict: Verdict): Verdict {
  if (verdict === 'allow' || verdict === 'ask' || (typeof verdict === 'object' && typeof verdict?.deny === 'string')) return verdict
  throw new TypeError(MSG.invalidVerdict(name))
}

/** Keeps whole characters, and says so when something is missing. */
export function cutOutput(content: string, maxBytes: number): string {
  const bytes = Buffer.from(content)
  if (bytes.length <= maxBytes) return content
  let end = maxBytes
  // Not in the middle of a character, whose further bytes start with 10.
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--
  return `${bytes.toString('utf8', 0, end)}\n${MSG.toolOutputCut(end, bytes.length)}`
}
