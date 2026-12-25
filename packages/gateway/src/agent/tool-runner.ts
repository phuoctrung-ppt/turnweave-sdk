import type { ToolCall } from '../contracts/model.js'
import { AGENT_MESSAGES as MSG } from '../messages/agent.js'
import { validateInput } from '../tools/schema.js'
import type { ReadTool, ToolHooks, ToolOutput, ToolResult, Verdict } from '../tools/tool.js'
import type { toToolCall } from './tool-call.js'

const refused = (content: string): ToolResult => ({ content, isError: true })

/**
 * Takes one call of the model to its result: check, `beforeTool`, check again, `authorize`, run, `afterTool`. The order is what makes it
 * safe: whatever runs has been authorized with exactly these arguments. Throws only when the turn is cancelled, or `onToolError` throws.
 */
export async function runTool<C>(registry: ReadonlyMap<string, ReadTool<C>>, hooks: ToolHooks<C>,
  { call: requested, invalid }: ReturnType<typeof toToolCall>, ctx: C, signal: AbortSignal): Promise<ToolResult> {
  const tool = registry.get(requested.name)
  if (!tool) return refused(MSG.unknownTool(requested.name))
  if (invalid) return refused(invalid)
  const errors = validateInput(tool.inputSchema, requested.arguments)
  if (errors.length) return refused(MSG.invalidToolInput(requested.name, errors))

  let call: ToolCall = structuredClone(requested)
  const copy = () => structuredClone(call)
  try {
    let answer: ToolOutput | undefined
    const change = await hooks.beforeTool?.(copy(), ctx, signal)
    signal.throwIfAborted()
    if (change && 'output' in change) answer = change.output
    else if (change) {
      call = { ...call, arguments: structuredClone(change.arguments) }
      const wrong = validateInput(tool.inputSchema, call.arguments)
      // The host wrote these, so the model could not correct them.
      if (wrong.length) throw new TypeError(MSG.invalidChange(call.name, wrong))
    }

    const denied = refusal(call.name, hooks.authorize ? await hooks.authorize(copy(), tool, ctx, signal) : 'allow')
    signal.throwIfAborted()
    if (denied !== undefined) return refused(denied)

    let result = toResult(call.name, answer ?? await tool.execute(copy().arguments, ctx, signal))
    signal.throwIfAborted()
    if (hooks.afterTool) {
      result = toResult(call.name, await hooks.afterTool(copy(), { ...result }, ctx, signal))
      signal.throwIfAborted()
    }
    return result
  } catch (error) {
    signal.throwIfAborted()
    hooks.onToolError?.(error, copy(), ctx)
    return refused(MSG.toolFailed(call.name))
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
