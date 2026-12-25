import { describe, expect, it } from 'vitest'
import type { ModelMessage } from '../contracts/model.js'
import { buildTaskSummary, TASK_SUMMARY_CHARS } from './task-summary.js'

const call = (id: string, name: string, args: Record<string, unknown>): ModelMessage =>
  ({ role: 'assistant', content: '', toolCalls: [{ id, name, arguments: args }] })
const result = (id: string, name: string, ok: boolean, content = 'out'): ModelMessage =>
  ({ role: 'tool', toolCallId: id, toolName: name, toolSuccess: ok, content })

describe('buildTaskSummary', () => {
  it('states goal, plan, files, checks and progress', () => {
    const text = buildTaskSummary({ goal: 'Build page', contract: { criteria: [{ id: 'c1', text: 'tests pass' }], steps: [{ id: 's1', text: 'scaffold' }] },
      removed: [
        { role: 'assistant', content: 'Task 5 green. Now Task 6.' },
        call('w', 'write_file', { path: 'src/a.ts' }), result('w', 'write_file', true),
        call('p', 'apply_patch', { path: 'src/a.ts' }), result('p', 'apply_patch', true),
        call('t', 'run_command', { command: 'npm test' }), result('t', 'run_command', false, 'x'.repeat(3000) + 'FAIL a.test.ts'),
      ] })
    expect(text).toContain('Goal: Build page')
    expect(text).toContain('- s1: scaffold')
    expect(text).toContain('- c1: tests pass')
    expect(text).toContain('- src/a.ts (write_file×1, apply_patch×1)')
    expect(text).toContain('- npm test → failed')
    expect(text).toMatch(/Last failing check output \(end\):\n  [x]*FAIL a\.test\.ts/)
    expect(text).toContain('Task 5 green. Now Task 6.')
  })

  it('ignores piped commands as checks and failed edits as changes', () => {
    const text = buildTaskSummary({ goal: 'g', removed: [
      call('t', 'run_command', { command: 'npm test | tail -5' }), result('t', 'run_command', true),
      call('w', 'write_file', { path: 'b.ts' }), result('w', 'write_file', false) ] })
    expect(text).not.toContain('Check results')
    expect(text).not.toContain('Files changed')
  })

  it('keeps decisions and earlier user messages, not the goal', () => {
    const text = buildTaskSummary({ goal: 'the goal', removed: [
      { role: 'user', content: 'the goal' }, { role: 'user', content: 'also add dark mode' },
      { role: 'user', content: '[Loop phase: execution] internal', internal: true },
      { role: 'assistant', content: 'Decision: use zustand\nmore text' } ] })
    expect(text).toContain('Decision: use zustand')
    expect(text).toContain('also add dark mode')
    expect(text).not.toContain('[Loop phase')
    expect(text.match(/the goal/g)).toHaveLength(1)
  })

  it('omits the failing output once a later check passed', () => {
    const text = buildTaskSummary({ goal: 'g', removed: [
      call('1', 'run_command', { command: 'npm test' }), result('1', 'run_command', false, 'BOOM'),
      call('2', 'run_command', { command: 'npm test' }), result('2', 'run_command', true) ] })
    expect(text).toContain('- npm test → passed')
    expect(text).not.toContain('BOOM')
  })

  it('stays within the limit and keeps header and goal', () => {
    const removed = Array.from({ length: 200 }, (_, i) => ({ role: 'assistant' as const, content: `note ${i} ` + 'y'.repeat(400) }))
    const text = buildTaskSummary({ goal: 'g', removed: [...removed, { role: 'user', content: 'u'.repeat(5000) }] })
    expect(text.length).toBeLessThanOrEqual(TASK_SUMMARY_CHARS)
    expect(text).toMatch(/^\[Context compacted by the runtime/)
    expect(text).toContain('Goal: g')
  })

  it('carries an earlier summary forward when it is compacted again', () => {
    const first = buildTaskSummary({ goal: 'g', removed: [
      { role: 'assistant', content: 'Decision: keep notes flat' },
      call('w0', 'write_file', { path: 'notes/n0.md' }), result('w0', 'write_file', true),
      call('t0', 'run_command', { command: 'npm run lint' }), result('t0', 'run_command', true),
      { role: 'user', content: 'use markdown' },
    ] })
    const prior: ModelMessage = { role: 'user', content: `${first}\n\nCurrent content of files you edited earlier (read by the runtime at compaction; use the sha256 as expected_sha256 when editing):\n=== notes/n0.md (sha256 x) ===\nOLD`, internal: true, retrievalQuery: '' }
    const second = buildTaskSummary({ goal: 'g', removed: [prior,
      call('w1', 'write_file', { path: 'notes/n1.md' }), result('w1', 'write_file', true),
      call('w2', 'apply_patch', { path: 'notes/n0.md' }), result('w2', 'apply_patch', true),
      call('t1', 'run_command', { command: 'npm test' }), result('t1', 'run_command', true),
    ] })
    expect(second).toContain('- notes/n1.md (write_file×1)')
    expect(second).toContain('- notes/n0.md (write_file×1, apply_patch×1)')
    expect(second).toContain('- npm run lint → passed')
    expect(second).toContain('- npm test → passed')
    expect(second).toContain('Decision: keep notes flat')
    expect(second).toContain('use markdown')
    expect(second).not.toContain('OLD')
    expect(second.match(/\[Context compacted by the runtime/g)).toHaveLength(1)
  })

  it('keeps multi-paragraph check output and goal intact through a second compaction', () => {
    const output = '> vitest run\n\nDecisions:\nnot a decision\n\nFAIL src/a.test.ts > adds\nAssertionError: expected 2 to be 3'
    const first = buildTaskSummary({ goal: 'line one\n\nEarlier user messages:\nfake', removed: [
      call('t', 'run_command', { command: 'npm test' }), result('t', 'run_command', false, output) ] })
    const prior: ModelMessage = { role: 'user', content: first, internal: true, retrievalQuery: '' }
    const second = buildTaskSummary({ goal: 'g', removed: [prior] })
    expect(second).toContain('AssertionError: expected 2 to be 3')
    expect(second).toContain('> vitest run')
    expect(second).not.toMatch(/^Decision.*\n- ?not a decision/m)
    expect(second).not.toContain('Decisions:\nnot a decision\n\n')
    expect(second).not.toMatch(/Earlier user messages:\nfake/)
  })

  it('caps long lists so checks, notes and user messages still fit', () => {
    const removed: ModelMessage[] = []
    for (let i = 0; i < 150; i++) removed.push(call(`w${i}`, 'write_file', { path: `src/components/generated/file-${i}.tsx` }), result(`w${i}`, 'write_file', true))
    for (let i = 0; i < 50; i++) removed.push({ role: 'assistant', content: `Decision: choice ${i} ${'d'.repeat(60)}` })
    removed.push(call('t', 'run_command', { command: 'npm test' }), result('t', 'run_command', true), { role: 'user', content: 'keep the dark theme' })
    const text = buildTaskSummary({ goal: 'g', removed })
    expect(text.length).toBeLessThanOrEqual(TASK_SUMMARY_CHARS)
    expect(text).toContain('- src/components/generated/file-149.tsx')
    expect(text).toContain('- npm test → passed')
    expect(text).toContain('Decision: choice 49')
    expect(text).toContain('keep the dark theme')
    expect(text).toContain('Your progress notes')
  })
})
