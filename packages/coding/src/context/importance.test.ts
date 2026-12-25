import { describe, expect, it } from 'vitest'
import { prioritizeContextEvidence } from './importance.js'

describe('prioritizeContextEvidence', () => {
  it('orders pending, changed or failed, recent reads, and old searches', () => {
    const evidence = [
      { kind: 'old-search' as const, id: 'search-old' },
      { kind: 'recent-read' as const, id: 'read-recent' },
      { kind: 'edited-or-failed' as const, id: 'edit-failed' },
      { kind: 'pending' as const, id: 'call-pending' },
    ]

    expect(prioritizeContextEvidence(evidence).map(item => item.id)).toEqual([
      'call-pending', 'edit-failed', 'read-recent', 'search-old',
    ])
  })
})
