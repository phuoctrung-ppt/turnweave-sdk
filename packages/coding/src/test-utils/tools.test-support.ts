import type { ToolCall } from '../contracts/model.js'
import { issueExecutePermit } from '../tools/execute-permit.js'
import { dispatchTool } from '../tools/dispatcher.js'
import type { ToolContext, ToolRegistry } from '../tools/registry.js'

/** Unit tool fixtures enter a real Execute action; no dispatcher check is bypassed. */
export function dispatchWithPermit(registry: ToolRegistry, call: ToolCall, context: ToolContext) {
  const executeContext = { taskId: 'unit-task', requestId: `unit-${call.id}`, phase: 'executing' }
  return dispatchTool(registry, call, { ...context, executeContext, executePermit: issueExecutePermit(executeContext, call.id) })
}
