import type { ToolCall } from '../contracts/model.js'
import { AGENT_MESSAGES as MSG } from '../messages/agent.js'
import { validateInput } from '../tools/schema.js'
import type { ReadTool, ToolHooks, ToolOutput, ToolResult, Verdict } from '../tools/tool.js'
import { abortable, timeLimit } from './abortable.js'
import type { toToolCall } from './tool-call.js'

const refused = (content: string): ToolResult => ({ content, isError: true })

/**
 * Takes one call of the model to its result: check, `beforeTool`, check again, `authorize`, run, `afterTool`. The order is what makes it
 * safe: whatever runs has been authorized with exactly these arguments. Throws only when the turn is cancelled, or `onToolError` throws.
 * Nothing is waited for once the signal aborts.
 */
export async function runTool<C>(registry: ReadonlyMap<string, ReadTool<C>>, hooks: ToolHooks<C>,
  { call: requested, invalid }: ReturnType<typeof toToolCall>, ctx: C, signal: AbortSignal, timeoutMs: number): Promise<ToolResult> {
  const tool = registry.get(requested.name)
  if (!tool) return refused(MSG.unknownTool(requested.name))
  if (invalid) return refused(invalid)
  const errors = validateInput(tool.inputSchema, requested.arguments)
  if (errors.length) return refused(MSG.invalidToolInput(requested.name, errors))

  let call: ToolCall = structuredClone(requested)
  let failure = MSG.toolFailed(call.name)
  const copy = () => structuredClone(call)
  const execute = async () => {
    const limit = timeLimit(timeoutMs, () => new DOMException(MSG.toolTimeout(call.name, timeoutMs), 'TimeoutError'), signal)
    try { return await abortable(tool.execute(copy().arguments, ctx, limit.signal), limit.signal) } catch (error) {
      if (!limit.expired()) throw error
      // A tool that stops at its signal may do so with an error of its own.
      failure = MSG.toolTimedOut(call.name)
      throw limit.signal.reason
    } finally { limit.clear() }
  }
  try {
    let answer: ToolOutput | undefined
    const change = await abortable(hooks.beforeTool?.(copy(), ctx, signal), signal)
    signal.throwIfAborted()
    if (change && 'output' in change) answer = change.output
    else if (change) {
      call = { ...call, arguments: structuredClone(change.arguments) }
      const wrong = validateInput(tool.inputSchema, call.arguments)
      // The host wrote these, so the model could not correct them.
      if (wrong.length) throw new TypeError(MSG.invalidChange(call.name, wrong))
    }

    const denied = refusal(call.name, hooks.authorize ? await abortable(hooks.authorize(copy(), tool, ctx, signal), signal) : 'allow')
    signal.throwIfAborted()
    if (denied !== undefined) return refused(denied)

    let result = toResult(call.name, answer ?? await execute())
    signal.throwIfAborted()
    if (hooks.afterTool) {
      result = toResult(call.name, await abortable(hooks.afterTool(copy(), { ...result }, ctx, signal), signal))
      signal.throwIfAborted()
    }
    return result
  } catch (error) {
    signal.throwIfAborted()
    hooks.onToolError?.(error, copy(), ctx)
    return refused(failure)
  }
}

/** What the model is told when the call may not run. Anything that is no clear answer is a mistake of the host, and never a yes. */
function refusal(name: string, verdict: Verdict): string | undefined {
  if (verdict === 'allow') return undefined
  if (verdict === 'ask') return MSG.needsApproval(name)
  if (typeof verdict === 'object' && typeof verdict?.deny === 'string') return MSG.denied(name, verdict.deny)
  throw new TypeError(MSG.invalidVerdict(name))
}

function toResult(name: string, output: ToolOutput): ToolResult {
  if (typeof output === 'string') return { content: output }
  if (typeof output?.content !== 'string') throw new TypeError(MSG.toolResultNotText(name))
  const { content, data, isError } = output
  return { content, ...(data !== undefined && { data }), ...(isError === true && { isError }) }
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
