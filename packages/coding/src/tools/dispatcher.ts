import type { ToolCall } from '../contracts/model.js'
import type { ToolContext, ToolError, ToolErrorCode, ToolRegistry, ToolResult } from './registry.js'
import { validateInput } from './schema.js'
import { validateExecutePermit, consumeExecutePermit } from './execute-permit.js'
import { DISPATCHER_MESSAGES as MSG } from '../messages/tools.js'

export async function dispatchTool(
  registry: ToolRegistry,
  call: ToolCall,
  context: ToolContext,
): Promise<ToolResult> {
  if (context.signal.aborted) return failure(call, 'cancelled', MSG.aborted)
  const tool = registry.get(call.name)
  if (!tool) {
    return failure(call, 'unknown_tool', MSG.unknownTool(call.name))
  }

  const schemaErrors = validateInput(tool.inputSchema, call.arguments)
  if (schemaErrors.length > 0) {
    return failure(call, 'invalid_input', schemaErrors.join('; '))
  }

  if (!context.executeContext) return failure(call, 'denied', 'Missing Execute lifecycle context')
  const admittedAt = Date.now()
  const validation = validateExecutePermit(context.executePermit, context.executeContext, call.id, admittedAt)
  if (!validation.ok) {
    return failure(call, 'denied', `Execute permit invalid: ${validation.reason}`)
  }

  const paths = tool.paths?.(call.arguments) ?? []
  const decision = context.policy.evaluate({ toolName: tool.name, effect: tool.effect, paths, input: call.arguments })

  if (decision.action === 'deny') {
    return failure(call, 'denied', decision.reason)
  }

  if (decision.action === 'ask') {
    if (!context.approve) {
      return failure(call, 'approval_required', decision.reason)
    }
    const approved = await context.approve({ call, effect: tool.effect, reason: decision.reason })
    if (!approved) {
      return failure(call, 'approval_denied', MSG.approvalDenied(call.name))
    }
  }

  if (decision.action === 'allow' && decision.auto) {
    try { context.onAutoApprove?.(decision.auto) } catch { /* audit hooks do not change tool outcomes */ }
  }

  if (context.signal.aborted) return failure(call, 'cancelled', MSG.aborted)

  const reserved = consumeExecutePermit(context.executePermit, context.executeContext, call.id, admittedAt)
  if (!reserved.ok) return failure(call, 'denied', `Execute permit invalid: ${reserved.reason}`)
  const notifyMutation = () => {
    if (!tool.mutation || !context.onMutation) return
    const paths = tool.mutation === 'paths' ? (tool.paths?.(call.arguments) ?? []) : undefined
    const source = tool.mutationSource ?? (tool.mutation === 'paths' ? 'file' : 'shell')
    try { context.onMutation({ workspaceRoot: context.policy.workspaceRoot, paths, source }, tool.name) } catch { /* hooks do not change tool outcomes */ }
  }
  let started = false
  try {
    const directive = await context.onDispatch?.(tool, call)
    if (context.signal.aborted) return failure(call, 'cancelled', MSG.aborted)
    if (directive?.type === 'replay') {
      return directive.success
        ? { ok: true, output: directive.content, toolCallId: call.id, toolName: call.name, replayed: true }
        : { ok: false, error: { code: 'execution_failed', message: directive.content }, toolCallId: call.id, toolName: call.name, replayed: true }
    }
    started = true
    const outcome = await tool.execute(call.arguments, { ...context, toolCallId: call.id })
    if (outcome.ok || tool.mutation === 'workspace') notifyMutation()
    return { ...outcome, toolCallId: call.id, toolName: call.name }
  } catch (err) {
    if (started && tool.mutation === 'workspace') notifyMutation()
    return failure(call, 'execution_failed', String(err))
  }
}

function failure(call: ToolCall, code: ToolErrorCode, message: string): ToolResult {
  const error: ToolError = { code, message }
  return { ok: false, error, toolCallId: call.id, toolName: call.name }
}
