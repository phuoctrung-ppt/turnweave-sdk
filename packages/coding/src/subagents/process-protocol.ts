import type { ModelEvent, ModelMessage, ModelRequest, ToolCall } from '../contracts/model.js'
import type { AgentActivityEvent } from '../agent/events.js'
import type { AgentResult } from '../agent/core.js'
import type { PolicyMode } from '../policy/engine.js'
import type { LoopLimits } from '../agent/loop-guard.js'
import type { ToolDefinition, ToolExecution } from '../tools/registry.js'

export interface RemoteToolSpec {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  effect: ToolDefinition['effect']
  concurrency?: ToolDefinition['concurrency']
  mutation?: ToolDefinition['mutation']
  mutationSource?: ToolDefinition['mutationSource']
  builtin: boolean
}
export interface SerializedError { message: string; name?: string; code?: string; retryable?: boolean; reason?: string }
export type WorkerInput =
  | { type: 'start'; evidenceIgnore?: string[]; limits?: LoopLimits; review?: import('../agent/loop-controller.js').ReviewMode; model: string; configDir: string; workspaceRoot: string; mode: PolicyMode; basePrompt: string; message: string; history: ModelMessage[]; tools: RemoteToolSpec[]; retrieveContext?: boolean; diagnosticHints?: boolean; deadlineAt?: number; /** Image store directory; unset when the model cannot view images. */ imageDir?: string }
  | { type: 'cancel' }
  | { type: 'model-event'; id: string; event: ModelEvent }
  | { type: 'model-end'; id: string; error?: SerializedError }
  | { type: 'rpc-result'; id: string; result?: ToolExecution | boolean | string; error?: SerializedError }
export type WorkerOutput =
  | { type: 'mutation'; paths?: string[]; source: 'file' | 'shell' | 'mcp' }
  | { type: 'diagnostics'; id: string }
  | { type: 'checkpoint'; id: string; snapshot: import('../agent/loop-snapshot.js').AgentLoopSnapshot; messages: ModelMessage[] }
  | { type: 'reserve-tool'; id: string; call: ToolCall }
  | { type: 'context'; id: string; query: string }
  | { type: 'request'; id: string; request: ModelRequest }
  | { type: 'tool'; id: string; callId: string; name: string; input: unknown; sessionId: string; execution: import('../tools/execute-permit.js').ExecutePermitContext }
  | { type: 'approve'; id: string; call: ToolCall }
  | { type: 'event'; event: AgentActivityEvent }
  | { type: 'result'; result: AgentResult; history: ModelMessage[] }
  | { type: 'failure'; error: SerializedError; history: ModelMessage[] }

export function serializeError(error: unknown): SerializedError {
  if (!(error instanceof Error)) return { message: String(error) }
  const detail = error as Error & { code?: string; retryable?: boolean; reason?: string }
  return { message: detail.message, name: detail.name, code: detail.code, retryable: detail.retryable, reason: detail.reason }
}
