import type { ModelMessage } from '../contracts/model.js'
import type { AgentLoopSnapshot } from '../agent/loop-snapshot.js'
import type { JournalEvent } from './journal.js'

/**
 * Writes loop checkpoints as deltas: messages are immutable once appended, so
 * an identical object at the same index is already on disk. Only the suffix
 * after the first differing message is written, with `base` marking where it
 * starts. A long session therefore grows its journal linearly, not quadratically.
 * Switching to another session always starts with a full checkpoint.
 */
export class CheckpointJournal {
  private written: readonly ModelMessage[] = []
  private sessionId?: string

  constructor(private readonly append: (sessionId: string, event: JournalEvent) => Promise<void>) {}

  async write(sessionId: string, snapshot: AgentLoopSnapshot | undefined, messages: readonly ModelMessage[]): Promise<void> {
    let base = 0
    if (sessionId === this.sessionId) {
      const limit = Math.min(this.written.length, messages.length)
      while (base < limit && this.written[base] === messages[base]) base++
    }
    // Record before awaiting: an overlapping write must diff against this one, which the store appends first.
    const written = messages.slice()
    this.sessionId = sessionId
    this.written = written
    try {
      await this.append(sessionId, { type: 'loop-checkpoint', snapshot, messages: messages.slice(base), ...(base > 0 && { base }) })
    } catch (error) {
      // What reached the disk is unknown; the next checkpoint must be complete.
      if (this.written === written) this.written = []
      throw error
    }
  }
}
