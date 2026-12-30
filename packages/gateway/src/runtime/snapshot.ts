import type { ModelMessage, ModelUsage } from '../contracts/model.ts'
import type { LoopState } from '../loop/loop.ts'
import type { OpenCall, RunState } from '../agent/run-state.ts'

/** A JSON snapshot of one turn; keep execution-only state outside RunState. */
export function snapshot(
  runId: string,
  messages: ModelMessage[],
  calls: OpenCall[],
  rounds: number,
  toolCalls: number,
  usage: ModelUsage | undefined,
  loop?: LoopState,
): RunState {
  return {
    schemaVersion: loop ? 2 : 1,
    runId,
    messages,
    calls,
    used: { rounds, toolCalls },
    usage: { ...usage },
    ...(loop && { loop }),
  }
}
