import { describe, expect, it } from 'vitest'
import { createSubagentResult, formatSubagentResult } from './results.js'

describe('subagent results (T20)', () => {
  it('returns the summary, changed files, test evidence and unresolved issues as structured data', () => {
    const result = createSubagentResult({
      agentResult: { content: 'Implemented worktree isolation.', iterations: 3, toolCallCount: 4 },
      changedFiles: ['src/subagents/worktrees.ts', 'src/subagents/results.ts'],
      testEvidence: ['npm test -- src/subagents/worktrees.test.ts (passed)'],
      unresolvedIssues: ['Parent branch moved; patch was not applied.'],
    })

    expect(result).toMatchObject({
      summary: 'Implemented worktree isolation.',
      changedFiles: ['src/subagents/results.ts', 'src/subagents/worktrees.ts'],
      testEvidence: ['npm test -- src/subagents/worktrees.test.ts (passed)'],
      unresolvedIssues: ['Parent branch moved; patch was not applied.'],
      content: 'Implemented worktree isolation.',
      iterations: 3,
      toolCallCount: 4,
    })
    expect(formatSubagentResult(result)).toContain('Changed files (2)')
    expect(formatSubagentResult(result)).toContain('Unresolved issues (1)')
  })

  it('uses an explicit fallback summary and always returns all result sections', () => {
    const result = createSubagentResult({
      agentResult: { content: '   ', iterations: 1, toolCallCount: 0 },
    })

    expect(result.summary).toBe('Subagent completed without a written summary.')
    expect(result.changedFiles).toEqual([])
    expect(result.testEvidence).toEqual([])
    expect(result.unresolvedIssues).toEqual([])
  })
})
