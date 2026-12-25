import type { ImageRef, ToolCall } from '../contracts/model.js'
import type { PolicyEngine, ToolEffect } from '../policy/engine.js'
import { assertSupportedSchema } from './schema.js'
import { TOOL_REGISTRY_MESSAGES as MSG } from '../messages/tools.js'

export type { ToolEffect }

export type ToolErrorCode =
  | 'unknown_tool'
  | 'not_found'
  | 'invalid_input'
  | 'denied'
  | 'approval_required'
  | 'approval_denied'
  | 'cancelled'
  | 'timeout'
  | 'conflict'
  | 'execution_failed'

export interface ToolError {
  code: ToolErrorCode
  message: string
}

export type ToolExecution =
  | { ok: true; output: string; /** Images the model gets to see after the tool results. */ images?: ImageRef[] }
  | { ok: false; error: ToolError }

export type ToolResult = ToolExecution & {
  toolCallId: string
  toolName: string
  replayed?: true
}

export interface ToolReplayDirective {
  type: 'replay'
  success: boolean
  content: string
}

export interface ApprovalRequest {
  call: ToolCall
  effect: ToolEffect
  reason: string
}

export interface ToolOutputChunk {
  stream: 'stdout' | 'stderr'
  text: string
}

export interface ToolContext {
  sessionId: string
  agentId: string
  /** Model call id for correlation across tool adapters and IPC. */
  toolCallId?: string
  policy: PolicyEngine
  approve?: (request: ApprovalRequest) => Promise<boolean>
  /** Called when policy allowed a non-read action through an auto-approve rule (for audit output). */
  onAutoApprove?: (rule: string) => void
  signal: AbortSignal
  /** Cap on the output kept per stream (stdout, stderr) by tools that capture process output. */
  maxOutputBytes?: number
  /** Called by a tool that ran a process when it exited on its own (not timed out, cancelled or failed to start). */
  onExited?: (info?: { truncated: boolean }) => void
  // Receives live output from a running process (used by the UI).
  onOutput?: (chunk: ToolOutputChunk) => void
  // Mutation notice callback after a successful tool.
  onMutation?: (notice: import('../lsp/types.js').MutationNotice, toolName?: string) => void
  /** Called after authorization, immediately before executing an admitted action. */
  onDispatch?: (tool: ToolDefinition, call: ToolCall) => void | ToolReplayDirective | Promise<void | ToolReplayDirective>
  // Mandatory at dispatchTool; optional on contexts used by internal implementations directly.
  executePermit?: import('./execute-permit.js').ExecutePermit
  // Active task/request/phase context for permit validation.
  executeContext?: import('./execute-permit.js').ExecutePermitContext
  /**
   * sha256 of each file as this agent last read or wrote it, by absolute path.
   * write_file and delete_file accept a file still in that state without expected_sha256.
   */
  knownHashes?: Map<string, string>
  /** Where tools put images for the model; unset when the model cannot view any. */
  imageStore?: import('../images/store.js').ImageStore
}

export type ToolConcurrency = 'safe' | 'exclusive'

export interface ToolDefinition {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  effect: ToolEffect
  /** Scheduler hint: 'safe' may run in parallel, 'exclusive' must run serially. Defaults from effect. */
  concurrency?: ToolConcurrency
  // Returns paths the tool will touch; called only after input has passed schema validation.
  paths?: (input: unknown) => string[]
  // Mutation scope: 'paths' cho file edits, 'workspace' cho shell/MCP.
  mutation?: 'paths' | 'workspace'
  // Mutation source for notices.
  mutationSource?: 'file' | 'shell' | 'mcp'
  /** Compatibility name: dispatched when a model calls it, never offered in the tool list. */
  hiddenAlias?: boolean
  /** Listed by name only (through load_tool) until the model loads it; dispatched either way. */
  deferred?: boolean
  execute(input: unknown, context: ToolContext): Promise<ToolExecution>
}

export function toolConcurrency(tool: ToolDefinition | undefined): ToolConcurrency {
  if (!tool || tool.effect !== 'read') return 'exclusive'
  if (tool.concurrency) return tool.concurrency
  return tool.effect === 'read' ? 'safe' : 'exclusive'
}

export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>()

  register(tool: ToolDefinition): void {
    if (this.tools.has(tool.name)) {
      throw new Error(MSG.duplicate(tool.name))
    }
    assertSupportedSchema(tool.inputSchema)
    this.tools.set(tool.name, tool)
  }

  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name)
  }

  unregister(name: string): boolean {
    return this.tools.delete(name)
  }

  list(): ToolDefinition[] {
    return [...this.tools.values()]
  }
}
