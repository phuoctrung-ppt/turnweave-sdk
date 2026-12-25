import { SESSION_MESSAGES as MSG } from '../messages/sessions.js'
import type { ModelMessage, ModelUsage } from '../contracts/model.js'
import { redact } from '../config/secrets.js'

export interface ChildLoopCheckpoint {
  childId: string; agentType: string; task: string; workspaceRoot?: string
  snapshot: import('../agent/loop-snapshot.js').AgentLoopSnapshot; messages: ModelMessage[]
}

/** Durable ownership/result marker; resume exposes recovery data and never replays a lease. */
export interface ChildSettlement {
  childId: string
  loopTaskId?: string
  status: 'completed' | 'failed' | 'cancelled'
  pendingIntegration: boolean
  result?: import('../subagents/results.js').SubagentResult
  workspaceRoot?: string
  parentRoot: string
  leaseId?: string
  baseCommit?: string
  collectionBaseCommit?: string
  mergeStatus?: import('../subagents/worktrees.js').ApplyWorktreeResult['status']
}

export type JournalEvent =
  | ({ type: 'child-loop-checkpoint' } & ChildLoopCheckpoint)
  | ({ type: 'child-settlement' } & ChildSettlement)
  /** `messages` replace history from index `base` (default 0: the whole history). */
  | { type: 'loop-checkpoint'; snapshot?: import('../agent/loop-snapshot.js').AgentLoopSnapshot; messages: ModelMessage[]; base?: number }
  | { type: 'session-start'; at: string }
  | { type: 'session-end'; at: string }
  | { type: 'message'; message: ModelMessage }
  | { type: 'usage'; usage: ModelUsage }
  | { type: 'tool-started'; callId: string; toolName: string; at: string }
  | { type: 'tool-finished'; callId: string; toolName: string; success: boolean; content: string; at: string }
  | { type: 'session-name'; name: string; at: string }
  | { type: 'session-tags'; tags: string[]; at: string }
  | { type: 'session-meta'; name?: string; tags?: string[]; at: string }

export function encodeEvent(event: JournalEvent, secrets: string[]): string {
  return `${redact(JSON.stringify(event), secrets)}\n`
}

export function decodeJournal(raw: string): { events: JournalEvent[]; truncatedTail: boolean } {
  const lines = raw.split('\n')
  const lastIndex = lines.map(line => line.trim() !== '').lastIndexOf(true)
  const events: JournalEvent[] = []
  let truncatedTail = false

  lines.forEach((line, index) => {
    if (line.trim() === '') return
    try {
      events.push(JSON.parse(line) as JournalEvent)
    } catch (err) {
      if (index === lastIndex) {
        truncatedTail = true
        return
      }
      throw new Error(MSG.corruptJournal(index + 1), { cause: err })
    }
  })

  return { events, truncatedTail }
}