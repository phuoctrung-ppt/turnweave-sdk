import { describe, it, expect } from 'vitest'
import {
  LoopController,
  type ExecutionContract,
  type CheckEvidence,
} from './loop-controller.js'

describe('LoopController execution contract', () => {
  it('rejects empty criteria', () => {
    const c = new LoopController()
    expect(() =>
      c.prepare({ goal: 'g', taskKind: 'implementation', criteria: [], steps: [{ id: 's1', text: 'step' }], verificationStrategy: 'tests' }),
    ).toThrow()
  })

  it('rejects empty steps', () => {
    const c = new LoopController()
    expect(() =>
      c.prepare({ goal: 'g', taskKind: 'implementation', criteria: [{ id: 'c1', text: 'crit' }], steps: [], verificationStrategy: 'tests' }),
    ).toThrow()
  })

  it('accepts valid contract', () => {
    const c = new LoopController()
    const contract = c.prepare({ goal: 'g', taskKind: 'implementation', criteria: [{ id: 'c1', text: 'crit' }], steps: [{ id: 's1', text: 'step' }], verificationStrategy: 'tests' })
    expect(contract.criteria).toHaveLength(1)
    expect(contract.steps).toHaveLength(1)
  })

  it('stores contract', () => {
    const c = new LoopController()
    c.prepare({ goal: 'g', taskKind: 'analysis', criteria: [{ id: 'c1', text: 'crit' }], steps: [{ id: 's1', text: 'step' }], verificationStrategy: 'reasoned' })
    expect(c.getContract()?.taskKind).toBe('analysis')
  })
})

describe('LoopController revisions and evidence', () => {
  it('starts at revision 0', () => {
    const c = new LoopController()
    expect(c.getRevision()).toBe(0)
  })

  it('mutation increments revision and invalidates prior checks', () => {
    const c = new LoopController()
    c.prepare({ goal: 'g', taskKind: 'implementation', criteria: [{ id: 'c1', text: 'crit' }], steps: [{ id: 's1', text: 'step' }], verificationStrategy: 'tests' })
    const ev: CheckEvidence = { id: 'e1', toolCallId: 't1', command: 'npm test', scope: '.', revision: 0, success: true, startedAt: 1, completedAt: 2 }
    c.recordCheck(ev)
    expect(c.eligibleChecks(0, '.')).toHaveLength(1)
    c.recordMutation() // dispatch of mutating action
    expect(c.getRevision()).toBe(1)
    expect(c.eligibleChecks(0, '.')).toHaveLength(0)
  })

  it('rejected mutation (never dispatched) does not invalidate', () => {
    const c = new LoopController()
    c.prepare({ goal: 'g', taskKind: 'implementation', criteria: [{ id: 'c1', text: 'crit' }], steps: [{ id: 's1', text: 'step' }], verificationStrategy: 'tests' })
    const ev: CheckEvidence = { id: 'e1', toolCallId: 't1', command: 'npm test', scope: '.', revision: 0, success: true, startedAt: 1, completedAt: 2 }
    c.recordCheck(ev)
    // no recordMutation call
    expect(c.eligibleChecks(0, '.')).toHaveLength(1)
  })

  it('check recorded only after success; failed check not eligible', () => {
    const c = new LoopController()
    c.prepare({ goal: 'g', taskKind: 'implementation', criteria: [{ id: 'c1', text: 'crit' }], steps: [{ id: 's1', text: 'step' }], verificationStrategy: 'tests' })
    const ev: CheckEvidence = { id: 'e2', toolCallId: 't2', command: 'npm test', scope: '.', revision: 0, success: false, startedAt: 1, completedAt: 2 }
    c.recordCheck(ev)
    expect(c.eligibleChecks(0, '.')).toHaveLength(0)
  })

  it('stale evidence (old revision) not eligible for current revision', () => {
    const c = new LoopController()
    c.prepare({ goal: 'g', taskKind: 'implementation', criteria: [{ id: 'c1', text: 'crit' }], steps: [{ id: 's1', text: 'step' }], verificationStrategy: 'tests' })
    const ev: CheckEvidence = { id: 'e1', toolCallId: 't1', command: 'npm test', scope: '.', revision: 0, success: true, startedAt: 1, completedAt: 2 }
    c.recordCheck(ev)
    c.recordMutation()
    // evidence bound to revision 0; current revision 1
    expect(c.eligibleChecks(1, '.')).toHaveLength(0)
  })

  it('scope mismatch excludes evidence', () => {
    const c = new LoopController()
    c.prepare({ goal: 'g', taskKind: 'implementation', criteria: [{ id: 'c1', text: 'crit' }], steps: [{ id: 's1', text: 'step' }], verificationStrategy: 'tests' })
    const ev: CheckEvidence = { id: 'e1', toolCallId: 't1', command: 'npm test', scope: 'src/', revision: 0, success: true, startedAt: 1, completedAt: 2 }
    c.recordCheck(ev)
    expect(c.eligibleChecks(0, '.')).toHaveLength(0)
    expect(c.eligibleChecks(0, 'src/')).toHaveLength(1)
  })
})

describe('LoopController completion authorization', () => {
  it('implementation task without check evidence cannot complete', () => {
    const c = new LoopController()
    c.prepare({ goal: 'g', taskKind: 'implementation', criteria: [{ id: 'c1', text: 'crit' }], steps: [{ id: 's1', text: 'step' }], verificationStrategy: 'tests' })
    c.registerCandidate('candidate', c.getRevision())
    const r = c.canComplete({ candidateId: 'candidate', candidateRevision: 0, hasCandidate: true, childEvidencePending: false })
    expect(r.ok).toBe(false)
    expect(r.issues.length).toBeGreaterThan(0)
  })

  it('implementation task with eligible check can complete (deterministic)', () => {
    const c = new LoopController()
    c.prepare({ goal: 'g', taskKind: 'implementation', criteria: [{ id: 'c1', text: 'crit' }], steps: [{ id: 's1', text: 'step' }], verificationStrategy: 'tests' })
    const ev: CheckEvidence = { id: 'e1', toolCallId: 't1', command: 'npm test', scope: '.', revision: 0, success: true, startedAt: 1, completedAt: 2 }
    c.recordCheck(ev)
    c.registerCandidate('candidate', c.getRevision())
    const r = c.canComplete({ candidateId: 'candidate', candidateRevision: 0, hasCandidate: true, childEvidencePending: false })
    expect(r.ok).toBe(true)
  })

  it('pending child evidence blocks completion', () => {
    const c = new LoopController()
    c.prepare({ goal: 'g', taskKind: 'implementation', criteria: [{ id: 'c1', text: 'crit' }], steps: [{ id: 's1', text: 'step' }], verificationStrategy: 'tests' })
    const ev: CheckEvidence = { id: 'e1', toolCallId: 't1', command: 'npm test', scope: '.', revision: 0, success: true, startedAt: 1, completedAt: 2 }
    c.recordCheck(ev)
    c.registerCandidate('candidate', c.getRevision())
    const r = c.canComplete({ candidateId: 'candidate', candidateRevision: 0, hasCandidate: true, childEvidencePending: true })
    expect(r.ok).toBe(false)
  })

  it('no candidate blocks completion', () => {
    const c = new LoopController()
    c.prepare({ goal: 'g', taskKind: 'answer', criteria: [{ id: 'c1', text: 'crit' }], steps: [{ id: 's1', text: 'step' }], verificationStrategy: 'reasoned' })
    c.registerCandidate('candidate', c.getRevision())
    const r = c.canComplete({ candidateId: 'candidate', candidateRevision: 0, hasCandidate: false, childEvidencePending: false })
    expect(r.ok).toBe(false)
  })

  it('answer task does not require check evidence', () => {
    const c = new LoopController()
    c.prepare({ goal: 'g', taskKind: 'answer', criteria: [{ id: 'c1', text: 'crit' }], steps: [{ id: 's1', text: 'step' }], verificationStrategy: 'reasoned' })
    c.registerCandidate('candidate', c.getRevision())
    const r = c.canComplete({ candidateId: 'candidate', candidateRevision: 0, hasCandidate: true, childEvidencePending: false })
    expect(r.ok).toBe(true)
  })

  it('authorizeCompletion requires prior canComplete ok', () => {
    const c = new LoopController()
    c.prepare({ goal: 'g', taskKind: 'answer', criteria: [{ id: 'c1', text: 'crit' }], steps: [{ id: 's1', text: 'step' }], verificationStrategy: 'reasoned' })
    expect(c.authorizeCompletion()).toBe(false)
    c.registerCandidate('candidate', 0)
    c.canComplete({ candidateId: 'candidate', candidateRevision: 0, hasCandidate: true, childEvidencePending: false })
    expect(c.authorizeCompletion()).toBe(true)
  })

  it('does not certify checks from a different workspace scope', () => {
    const c = new LoopController()
    c.prepare({ goal: 'g', taskKind: 'implementation', criteria: [{ id: 'c1', text: 'crit' }], steps: [{ id: 's1', text: 'step' }], verificationStrategy: 'tests' })
    c.recordCheck({ id: 'e', toolCallId: 't', command: 'npm test', scope: '/other-workspace', revision: 0, success: true, startedAt: 1, completedAt: 2 })
    c.registerCandidate('candidate', 0)
    expect(c.canComplete({ candidateId: 'candidate', candidateRevision: 0, hasCandidate: true, childEvidencePending: false, scope: '.' }).ok).toBe(false)
  })
})


describe('controller persistence and verdict references', () => {
  it('retains the real mutation requirement when restoring an analysis task', () => {
    const c = new LoopController()
    c.prepare({ goal: 'g', taskKind: 'analysis', criteria: [{ id: 'c', text: 'answer' }], steps: [{ id: 's', text: 'inspect' }], verificationStrategy: 'reasoned' })
    c.recordMutation()
    const restored = new LoopController()
    restored.restore(c.snapshot())
    restored.registerCandidate('candidate', 1)
    expect(restored.canComplete({ candidateId: 'candidate', candidateRevision: 1, hasCandidate: true, childEvidencePending: false }).ok).toBe(false)
  })
})

describe('LoopController review mode', () => {
  const contract: ExecutionContract = { goal: 'g', taskKind: 'implementation', criteria: [{ id: 'c1', text: 'crit' }], steps: [{ id: 's1', text: 'step' }], verificationStrategy: 'tests' }
  const reviewAfter = (mode: 'auto' | 'always' | 'off' | undefined, paths: string[]) => {
    const c = new LoopController(mode)
    c.prepare(contract)
    c.recordMutation(true, paths)
    return c.getCompletionPolicy().requiresReview
  }

  it('reviews by default only after a code file changed', () => {
    expect(reviewAfter(undefined, ['src/a.ts'])).toBe(true)
    expect(reviewAfter(undefined, ['README.md', 'docs/notes.txt'])).toBe(false)
    expect(reviewAfter(undefined, ['README.md', 'package.json'])).toBe(true)
    expect(reviewAfter(undefined, [])).toBe(false)
  })

  it('always and off override the file kind', () => {
    expect(reviewAfter('always', ['README.md'])).toBe(true)
    expect(reviewAfter('off', ['src/a.ts'])).toBe(false)
  })

  it('keeps the review obligation of a checkpoint that predates changed-path tracking', () => {
    const c = new LoopController()
    c.prepare(contract)
    c.recordMutation(true)
    const { codeChanged: _, ...old } = c.snapshot()
    const restored = new LoopController()
    restored.restore(old)
    expect(restored.getCompletionPolicy().requiresReview).toBe(true)
  })
})

describe('LoopController documentation-only changes', () => {
  const contract: ExecutionContract = { goal: 'g', taskKind: 'implementation', criteria: [{ id: 'c1', text: 'crit' }], steps: [{ id: 's1', text: 'step' }], verificationStrategy: 'tests' }
  const policyAfter = (...changes: string[][]) => {
    const c = new LoopController()
    c.prepare(contract)
    for (const paths of changes) c.recordMutation(true, paths)
    return c.getCompletionPolicy()
  }

  it('needs no check run when only documentation changed', () => {
    expect(policyAfter(['README.md'], ['docs/guide.mdx'])).toMatchObject({ verificationMode: 'strict', requiresCheck: false, requiresReview: false })
  })

  it('needs a check once a code file changed, or when nothing known changed', () => {
    expect(policyAfter(['README.md'], ['src/a.ts']).requiresCheck).toBe(true)
    expect(policyAfter([]).requiresCheck).toBe(true)
  })
})
