import type { ToolCall } from '../contracts/model.js'
import { AGENT_MESSAGES as MSG } from '../messages/agent.js'
import { validateInput } from '../tools/schema.js'
import type { ClientTool, Tool, ToolHooks, ToolResult, Verdict } from '../tools/tool.js'
import { abortable, timeLimit } from './abortable.js'
import type { OpenCall, ResumedCall } from './run-state.js'
import type { toToolCall } from './tool-call.js'
import { toResult } from './tool-result.js'

const refused = (content: string) => ({ result: { content, isError: true } satisfies ToolResult })

export interface ToolRun<C> {
  registry: ReadonlyMap<string, Tool<C> | ClientTool>
  hooks: ToolHooks<C>
  ctx: C
  signal: AbortSignal
  timeoutMs: number
}

/** A call of the model, or one that a suspended turn left open. */
export type Step = ReturnType<typeof toToolCall> | ResumedCall & { resumed: true }

/**
 * Takes one call to its result: check, `beforeTool`, check again, `authorize`, run, `afterTool`. The order is what makes it safe: whatever
 * runs has been authorized with exactly these arguments. Returns the call when it has to wait for someone, or with `hold` for its turn.
 * Throws only when the turn is cancelled, or `onToolError` throws. Nothing is waited for once the signal aborts.
 */
export async function runTool<C>({ registry, hooks, ctx, signal, timeoutMs }: ToolRun<C>, step: Step, hold: boolean): Promise<{ result: ToolResult } | { open: OpenCall }> {
  if ('rejected' in step && step.rejected) return { result: step.rejected }
  const { id, name, arguments: requested } = step.call
  const tool = registry.get(name)
  if (!tool) return refused(MSG.unknownTool(name))
  if ('invalid' in step && step.invalid) return refused(step.invalid)
  // Also when the turn goes on: the tool may be another one by now.
  const errors = validateInput(tool.inputSchema, requested)
  if (errors.length) return refused(MSG.invalidToolInput(name, errors))

  let call: ToolCall = structuredClone({ id, name, arguments: requested })
  let { approved, answer }: Partial<OpenCall> = 'resumed' in step ? step.call : {}
  let failure = MSG.toolFailed(name)
  const copy = () => structuredClone(call)
  const execute = async (run: Tool<C>['execute']) => {
    const limit = timeLimit(timeoutMs, () => new DOMException(MSG.toolTimeout(name, timeoutMs), 'TimeoutError'), signal)
    try { return await abortable(run(copy().arguments, ctx, limit.signal), limit.signal) } catch (error) {
      if (!limit.expired()) throw error
      // A tool that stops at its signal may do so with an error of its own.
      failure = MSG.toolTimedOut(name)
      throw limit.signal.reason
    } finally { limit.clear() }
  }
  try {
    // Not a second time: what was approved is what runs.
    const change = 'resumed' in step ? undefined : await abortable(hooks.beforeTool?.(copy(), ctx, signal), signal)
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
    if (typeof verdict === 'object') return refused(MSG.denied(name, verdict.deny))
    const open = { ...copy(), ...(approved && { approved }), ...(answer && { answer }) }
    if (verdict === 'ask' && !approved) return { open: { ...open, reason: 'approval' } }
    if (!answer) {
      if (!tool.execute) return { open: { ...open, reason: 'client-tool' } }
      if (hold) return { open }
      answer = toResult(name, await execute(tool.execute))
      signal.throwIfAborted()
    }
    if (hooks.afterTool) {
      answer = toResult(name, await abortable(hooks.afterTool(copy(), { ...answer }, ctx, signal), signal))
      signal.throwIfAborted()
    }
    return { result: answer }
  } catch (error) {
    signal.throwIfAborted()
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
