import type { ToolCall } from '../contracts/model.js'

export type ToolStatus = 'pending' | 'running' | 'completed' | 'failed' | 'unknown'
export interface ToolEntry {
  id: string
  name: string
  status: ToolStatus
  startedAt?: number
  finishedAt?: number
}
/** Per turn. Never persist arguments, outputs or credentials in the execution log. */
export class ToolJournal {
  private readonly entries = new Map<string, ToolEntry>()
  constructor(saved: readonly ToolEntry[] = []) {
    for (const entry of saved)
      this.entries.set(entry.id, { ...entry, status: entry.status === 'running' ? 'unknown' : entry.status })
  }
  pending({ id, name }: Pick<ToolCall, 'id' | 'name'>) {
    if (!this.entries.has(id)) this.entries.set(id, { id, name, status: 'pending' })
  }
  start(id: string) {
    const entry = this.entries.get(id)
    if (entry?.status !== 'pending') throw Error('Tool is not pending')
    entry.status = 'running'
    entry.startedAt = Date.now()
  }
  finish(id: string, ok: boolean) {
    const entry = this.entries.get(id)
    if (!entry || !['running', 'pending'].includes(entry.status)) throw Error('Tool already settled or absent')
    entry.status = ok ? 'completed' : 'failed'
    entry.finishedAt = Date.now()
  }
  interrupt() {
    for (const entry of this.entries.values()) if (entry.status === 'running') entry.status = 'unknown'
  }
  snapshot() {
    return Array.from(this.entries.values(), (entry) => ({ ...entry }))
  }
}
