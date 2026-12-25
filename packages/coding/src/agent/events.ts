import type { SkillTraceEvent } from '../skills/tools.js'
import type { ModelUsage, ToolCall } from '../contracts/model.js'
import type { LoopStateName, LoopStopReason } from './loop-state.js'

// ── Agent ↔ UI events ─────────────────────────────────────────────────────────

export type AgentActivityEvent =
  | { type: 'loop-phase'; taskId: string; requestId: string; phase: LoopStateName }
  | { type: 'progress'; message: string; source?: 'assistant' }
  | { type: 'text-delta'; text: string }
  | { type: 'tool-call'; call: ToolCall }
  | { type: 'tool-result'; toolCallId: string; toolName: string; content: string; success: boolean }
  /** The model gets to see this image. */
  | { type: 'image-attached'; name: string; width: number; height: number; tokens: number; source: 'flag' | 'prompt' | 'tool' | 'mcp' }
  | { type: 'usage'; usage: ModelUsage }
  | { type: 'skill-trace'; event: SkillTraceEvent }
  | {
      type: 'workflow-start'
      workflow: string
      skill: { name: string; qualifiedName: string; scope: string }
      mode: 'normal' | 'plan'
      taskId?: string
    }
  /** draft: the last candidate the runtime held back; it never passed the completion gates. */
  | { type: 'loop-stopped'; reason: LoopStopReason; iteration: number; toolCallCount: number; draft?: string }

export type SubagentStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'

export type AgentEvent = AgentActivityEvent | {
  type: 'subagent-event'
  childId: string
  agentType: string
  task: string
  status: SubagentStatus
  pid?: number
  event?: AgentActivityEvent
}
