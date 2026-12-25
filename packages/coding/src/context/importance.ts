export type ContextEvidenceKind = 'pending' | 'edited-or-failed' | 'recent-read' | 'old-search'

export interface ContextEvidence {
  kind: ContextEvidenceKind
  id: string
  path?: string
  hash?: string
}

const PRIORITY: Record<ContextEvidenceKind, number> = {
  pending: 0,
  'edited-or-failed': 1,
  'recent-read': 2,
  'old-search': 3,
}

/** Keep the evidence order stable within each priority tier. */
export function prioritizeContextEvidence<T extends ContextEvidence>(evidence: readonly T[]): T[] {
  return evidence.map((item, index) => ({ item, index }))
    .sort((left, right) => PRIORITY[left.item.kind] - PRIORITY[right.item.kind] || left.index - right.index)
    .map(({ item }) => item)
}
