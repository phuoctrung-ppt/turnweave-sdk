import { DocumentSync } from './documents.js'
import type { Diagnostic, DiagnosticSnapshot, DiagnosticFreshness } from './types.js'
export class DiagnosticCollector {
  private readonly snapshots = new Map<string, DiagnosticSnapshot>()
  constructor(private readonly documents = new DocumentSync()) {}
  recordPush(path: string, items: Diagnostic[], version?: number, sourceHash?: string): void {
    const current = this.documents.get(path)
    const previous = this.snapshots.get(path)
    // A delayed old empty report cannot overwrite correlated current errors.
    if (version !== undefined && current && version < current.version && previous?.freshness === 'fresh' && this.correlate(path, current.version, current.hash)) return
    const hash = sourceHash ?? (version === current?.version ? current?.hash : undefined)
    const correlated = current && version === current.version && hash === current.hash
    const freshness: DiagnosticFreshness = version === undefined ? 'observed' : correlated ? 'fresh' : 'stale'
    this.snapshots.set(path, { freshness, items: items.slice(0, 200), ...(items.length > 200 ? { truncated: true } : {}), ...(version === undefined ? {} : { version, sourceHash: hash }) })
  }
  recordPull(path: string, items: Diagnostic[], version?: number, sourceHash?: string): void {
    this.recordPush(path, items, version, sourceHash)
  }
  markStale(path: string): void {
    const previous = this.snapshots.get(path)
    this.snapshots.set(path, { ...(previous ?? { items: [] }), freshness: 'stale' })
  }
  markUnavailable(path: string): void {
    const previous = this.snapshots.get(path)
    this.snapshots.set(path, { ...(previous ?? { items: [] }), freshness: 'unavailable' })
  }
  snapshot(path?: string): DiagnosticSnapshot {
    if (path) return this.snapshots.get(path) ?? { freshness: 'unavailable', items: [] }
    return combineSnapshots([...this.snapshots.values()])
  }
  correlate(path: string, version: number, sourceHash: string): boolean {
    const snap = this.snapshots.get(path)
    return snap?.version === version && snap.sourceHash === sourceHash
  }
}
export function combineSnapshots(snapshots: DiagnosticSnapshot[]): DiagnosticSnapshot {
  if (!snapshots.length) return { freshness: 'unavailable', items: [] }
  const rank: DiagnosticFreshness[] = ['unavailable', 'stale', 'observed', 'fresh']
  const freshness = rank.find(f => snapshots.some(s => s.freshness === f))!
  const items = snapshots.flatMap(s => s.items)
  return { freshness, items: items.slice(0, 200), ...(items.length > 200 || snapshots.some(s => s.truncated) ? { truncated: true } : {}) }
}
