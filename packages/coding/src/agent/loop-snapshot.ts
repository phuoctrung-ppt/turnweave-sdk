import type { LoopState } from './loop-state.js'
import type { LoopLimits } from './loop-guard.js'
import type { ControllerSnapshot } from './loop-controller.js'
import type { ProgressSnapshot } from './progress.js'

/** Versioned JSON-safe checkpoint. Restoring never automatically executes an action. */
export interface AgentLoopSnapshot {
  version: 1
  policyMode?: import('../policy/engine.js').PolicyMode
  id: string
  state: LoopState
  stage: import('./loop-protocol.js').LoopStage
  limits: { [K in keyof Required<LoopLimits>]: number | 'unlimited' }
  progress: ProgressSnapshot
  controller: ControllerSnapshot
  requestId: string
  goal: string
  requiredTaskKind?: import('./loop-protocol.js').TaskKind
  /** Inherited absolute task deadline, retained across process restoration. */
  deadlineAt?: number
  feedback: string[]
  pendingPrompt?: string
  controlRetries?: number
  rejections?: number
  /** History units right after the last in-task compaction, so a resumed task keeps waiting. */
  compactedAtUnits?: number
  candidate?: { content: string; index: number; revision: number; stamp?: import('./loop-controller.js').CandidateStamp }
  workspace?: { root: string; files: Array<[string, string]>; createdAt: number }
  retryable: boolean
  interrupted: boolean
}
