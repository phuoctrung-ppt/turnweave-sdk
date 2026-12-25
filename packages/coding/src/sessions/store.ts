import { SESSION_MESSAGES as MSG } from '../messages/sessions.js'
import { appendFile, mkdir, readFile } from 'fs/promises'
import { join } from 'path'
import type { ModelMessage, ModelUsage } from '../contracts/model.js'
import { decodeJournal, encodeEvent, type JournalEvent } from './journal.js'
import { replaySession } from './session-replayer.js'

export interface InterruptedTool {
  callId: string
  toolName: string
}

export interface SessionState {
  childLoops: Record<string, import('./journal.js').ChildLoopCheckpoint>
  childSettlements: Record<string, import('./journal.js').ChildSettlement>
  activeLoop?: import('../agent/loop-snapshot.js').AgentLoopSnapshot
  sessionId: string
  status: 'new' | 'active' | 'ended'
  messages: ModelMessage[]
  usage: ModelUsage
  interruptedTools: InterruptedTool[]
  truncatedTail: boolean
  name?: string
  tags?: string[]
}

export interface SessionStoreOptions {
  secrets?: string[]
}

const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/
const INTERRUPTED_RESULT =
  MSG.unknownResult

export class JsonlSessionStore {
  constructor(
    private readonly dir: string,
    private readonly options: SessionStoreOptions = {},
  ) {}

  get directory(): string { return this.dir }

  private readonly writes = new Map<string, Promise<void>>()
  async append(sessionId: string, event: JournalEvent): Promise<void> {
    const file = this.pathFor(sessionId)
    const encoded = encodeEvent(event, this.options.secrets ?? [])
    const previous = this.writes.get(sessionId) ?? Promise.resolve()
    const writing = previous.then(async () => {
      await mkdir(this.dir, { recursive: true, mode: 0o700 })
      await appendFile(file, encoded, { mode: 0o600 })
    })
    this.writes.set(sessionId, writing)
    try { await writing } finally { if (this.writes.get(sessionId) === writing) this.writes.delete(sessionId) }
  }

  async load(sessionId: string): Promise<SessionState> {
    const file = this.pathFor(sessionId)
    const raw = await readFile(file, 'utf8').catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return ''
      throw err
    })
    const { events, truncatedTail } = decodeJournal(raw)
    return replaySession(sessionId, events, truncatedTail)
  }

  private pathFor(sessionId: string): string {
    if (!SESSION_ID.test(sessionId)) {
      throw new Error(MSG.invalidSessionId(sessionId))
    }
    return join(this.dir, `${sessionId}.jsonl`)
  }
}
