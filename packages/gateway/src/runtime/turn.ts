import type { TokenEstimate } from '../agent/compaction.ts'
import type { ModelMessage, ModelUsage } from '../contracts/model.ts'
import type { Task } from '../loop/task.ts'

/** Execution-only state of one turn. A saved RunState is built separately from this. */
export interface TurnState<C> {
  messages: ModelMessage[]
  task: Task<C> | undefined
  runId: string
  rounds: number
  toolCalls: number
  usage: ModelUsage | undefined
  seen: Set<string>
  estimate: TokenEstimate
  summaries: boolean
}
