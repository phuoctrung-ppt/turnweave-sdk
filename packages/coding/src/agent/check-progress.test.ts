import { describe, expect, it } from 'vitest'
import { TurnProgress } from './progress.js'
import type { ToolCall } from '../contracts/model.js'
import type { WorkspaceSnapshot } from '../workspace/evidence-tracker.js'

const call = (command: string, cwd?: string): ToolCall => ({ id: command, name: 'run_command', arguments: { command, ...(cwd && { cwd }) } })
const workspace = (hash = 'original'): WorkspaceSnapshot => ({ root: '/project', files: new Map([['source.ts', hash]]), createdAt: 0 })
const execute = { kind: 'execute' } as const
const reserve = (progress: TurnProgress, command: string, cwd?: string) =>
  progress.reserveCheck(call(command, cwd), workspace(), 0)

describe('verification repetition recovery', () => {
  it('bounds repeated filtered checks but still permits one unfiltered evidence attempt', () => {
    const progress = new TurnProgress()
    expect(reserve(progress, 'npm test 2>&1 | tail -25')).toEqual(execute)
    progress.observe(call('npm test'), 'execute', { success: false, content: 'FAIL 1.2s' })
    progress.observe({ id: 'read', name: 'read_file', arguments: { path: 'source.ts' } }, 'read', { success: true, content: 'source' })
    expect(reserve(progress, 'npm run test 2>&1 | grep -E "FAIL|failed" | head -40')).toEqual(execute)
    progress.observe(call('npm test'), 'execute', { success: false, content: 'FAIL 2.4s' })
    expect(reserve(progress, 'npm test | tail -15')).toMatchObject({ kind: 'blocked', message: expect.stringContaining('not executed') })
    progress.takeRecovery('normal', false)
    expect(reserve(progress, 'npm run test')).toEqual(execute)
    expect(reserve(progress, 'npm run test')).toMatchObject({ kind: 'blocked' })
    expect(reserve(progress, 'npm run test')).toMatchObject({ kind: 'blocked' })
  })

  it('does not let invalid npm shortcuts exhaust the corrected script command', () => {
    const progress = new TurnProgress()
    expect(reserve(progress, 'npm typecheck')).toEqual(execute)
    expect(reserve(progress, 'npm typecheck')).toEqual(execute)
    expect(reserve(progress, 'npm run typecheck')).toEqual(execute)
    expect(reserve(progress, 'npm run typecheck')).toEqual(execute)
  })

  it('keeps focused checks, different checks and changed workspace inputs available', () => {
    const progress = new TurnProgress()
    expect(reserve(progress, 'npm test')).toEqual(execute)
    expect(reserve(progress, 'npm test')).toEqual(execute)
    expect(reserve(progress, 'npm run typecheck')).toEqual(execute)
    expect(reserve(progress, 'npm test -- src/lsp/pool.test.ts')).toEqual(execute)
    expect(reserve(progress, 'npm test', 'child')).toEqual(execute)
    expect(progress.reserveCheck(call('npm test'), workspace('edited'), 0)).toEqual(execute)
  })

  it('persists exhausted check attempts across checkpoints and transient recovery resets', () => {
    const progress = new TurnProgress()
    expect(reserve(progress, 'npm run typecheck')).toEqual(execute)
    expect(reserve(progress, 'npm run typecheck')).toEqual(execute)
    const restored = new TurnProgress()
    restored.restore(JSON.parse(JSON.stringify(progress.snapshot())))
    restored.clearRecovery()
    expect(reserve(restored, 'npm run typecheck 2>&1 | tail -30')).toMatchObject({ kind: 'blocked' })
  })

  it('does not refresh the check allowance for successful no-op writes', () => {
    const progress = new TurnProgress()
    expect(reserve(progress, 'npm test')).toEqual(execute)
    expect(reserve(progress, 'npm test')).toEqual(execute)
    progress.observe({ id: 'write', name: 'write_file', arguments: { path: 'source.ts', content: 'original' } }, 'write', { success: true, content: 'written' })
    expect(reserve(progress, 'npm test')).toMatchObject({ kind: 'blocked' })
  })

  it('does not mistake shell sequences or quoted shell syntax for an unchanged check', () => {
    const progress = new TurnProgress()
    for (let i = 0; i < 4; i++) {
      expect(reserve(progress, 'npm test && node repair.mjs')).toEqual(execute)
      expect(reserve(progress, 'npm test | node repair.mjs')).toEqual(execute)
      expect(reserve(progress, 'npm test; npm run build')).toEqual(execute)
    }
    expect(reserve(progress, 'npm test -- "file | tail -1"')).toEqual(execute)
    expect(reserve(progress, 'npm test -- "file | tail -1"')).toEqual(execute)
    expect(reserve(progress, 'npm test')).toEqual(execute)
  })

  it.each([
    { success: true, content: 'Tests passed' },
    { success: false, content: 'Tests failed: expected 2, received 1' },
  ])('replays the previous stable check status and output: $success', ({ success, content }) => {
    const progress = new TurnProgress()
    const source = call('npm test')
    expect(progress.reserveCheck(source, workspace(), 4)).toEqual(execute)
    progress.recordCheckResult(source, workspace(), 4, 'source-call', { success, content })

    expect(progress.reserveCheck(call('npm run test'), workspace(), 4)).toEqual({
      kind: 'replay', sourceToolCallId: 'source-call', success, content,
    })
    expect(progress.reserveCheck(call('npm test'), workspace(), 4)).toMatchObject({ kind: 'blocked' })
  })

  it('does not replay an unfiltered result for a filtered duplicate', () => {
    const progress = new TurnProgress()
    const source = call('npm test')
    expect(progress.reserveCheck(source, workspace(), 4)).toEqual(execute)
    progress.recordCheckResult(source, workspace(), 4, 'source-call', { success: true, content: 'complete output' })

    expect(progress.reserveCheck(call('npm test | tail -10'), workspace(), 4)).toMatchObject({
      kind: 'blocked', message: expect.stringContaining('only the same unfiltered verification command'),
    })
    expect(progress.reserveCheck(call('npm run test'), workspace(), 4)).toMatchObject({
      kind: 'replay', sourceToolCallId: 'source-call',
    })
  })

  it('executes a fresh check after workspace or controller revision changes', () => {
    const progress = new TurnProgress()
    const source = call('npm test')
    expect(progress.reserveCheck(source, workspace(), 4)).toEqual(execute)
    progress.recordCheckResult(source, workspace(), 4, 'source-call', { success: true, content: 'passed' })

    expect(progress.reserveCheck(call('npm test'), workspace('edited'), 4)).toEqual(execute)
    expect(progress.reserveCheck(call('npm test'), workspace(), 5)).toEqual(execute)
  })

  it('never replays filtered, arbitrary-shell, or unknown-completion outcomes', () => {
    const progress = new TurnProgress()
    const filtered = call('npm test | tail -10')
    expect(progress.reserveCheck(filtered, workspace(), 4)).toEqual(execute)
    progress.recordCheckResult(filtered, workspace(), 4, 'filtered-call', { success: true, content: 'partial output' })
    expect(progress.reserveCheck(filtered, workspace(), 4)).toEqual(execute)
    expect(progress.reserveCheck(call('npm test'), workspace(), 4)).toEqual(execute)
    progress.recordCheckResult(call('npm test'), workspace(), 4, 'unfiltered-call', { success: true, content: 'complete output' })
    expect(progress.reserveCheck(call('npm test'), workspace(), 4)).toMatchObject({ kind: 'replay', sourceToolCallId: 'unfiltered-call' })

    const unknown = new TurnProgress()
    const uncertain = call('npm run typecheck')
    expect(unknown.reserveCheck(uncertain, workspace(), 4)).toEqual(execute)
    unknown.recordCheckResult(uncertain, workspace(), 4, 'uncertain-call', {
      success: true, content: 'looks passed', completionUnknown: true,
    })
    expect(unknown.reserveCheck(uncertain, workspace(), 4)).toMatchObject({ kind: 'blocked' })

    const shell = new TurnProgress()
    const arbitrary = call('printf x >> attempts')
    expect(shell.reserveCheck(arbitrary, workspace(), 4)).toEqual(execute)
    shell.recordCheckResult(arbitrary, workspace(), 4, 'shell-call', { success: true, content: 'x' })
    expect(shell.reserveCheck(arbitrary, workspace(), 4)).toEqual(execute)
  })

  it('blocks replay when prior output is absent or exceeds the cache limit', () => {
    const progress = new TurnProgress()
    const absent = call('npm run typecheck')
    expect(progress.reserveCheck(absent, workspace(), 4)).toEqual(execute)
    progress.recordCheckResult(absent, workspace(), 4, 'empty-output', { success: true, content: '' })
    expect(progress.reserveCheck(absent, workspace(), 4)).toMatchObject({ kind: 'blocked', message: expect.stringContaining('missing') })

    const oversized = call('npm test')
    expect(progress.reserveCheck(oversized, workspace(), 4)).toEqual(execute)
    progress.recordCheckResult(oversized, workspace(), 4, 'oversized-call', {
      success: true, content: 'x'.repeat(16 * 1024 + 1),
    })
    expect(progress.reserveCheck(oversized, workspace(), 4)).toMatchObject({
      kind: 'blocked', message: expect.stringContaining('too large'),
    })
  })

  it('evicts the oldest result when the bounded replay cache is full', () => {
    const progress = new TurnProgress()
    for (let index = 0; index < 17; index++) {
      const source = call(`npm test -- case-${index}.test.ts`)
      expect(progress.reserveCheck(source, workspace(), 4)).toEqual(execute)
      progress.recordCheckResult(source, workspace(), 4, `source-${index}`, {
        success: true, content: `output-${index}`,
      })
    }

    expect(progress.reserveCheck(call('npm test -- case-0.test.ts'), workspace(), 4)).toMatchObject({ kind: 'blocked' })
    expect(progress.reserveCheck(call('npm test -- case-16.test.ts'), workspace(), 4)).toMatchObject({
      kind: 'replay', sourceToolCallId: 'source-16', content: 'output-16',
    })
  })

  it('preserves eligible results in JSON snapshots without executing them on restore', () => {
    const progress = new TurnProgress()
    const source = call('npm run typecheck')
    expect(progress.reserveCheck(source, workspace(), 8)).toEqual(execute)
    progress.recordCheckResult(source, workspace(), 8, 'source-call', { success: true, content: 'typecheck passed' })
    const restored = new TurnProgress()
    restored.restore(JSON.parse(JSON.stringify(progress.snapshot())))

    expect(restored.reserveCheck(call('npm run typecheck'), workspace(), 8)).toEqual({
      kind: 'replay', sourceToolCallId: 'source-call', success: true, content: 'typecheck passed',
    })
  })

  it('reports an unavailable result instead of rerunning after its snapshot cache entry is lost', () => {
    const progress = new TurnProgress()
    const source = call('npm run typecheck')
    expect(progress.reserveCheck(source, workspace(), 8)).toEqual(execute)
    progress.recordCheckResult(source, workspace(), 8, 'source-call', { success: true, content: 'typecheck passed' })
    const saved = JSON.parse(JSON.stringify(progress.snapshot()))
    saved.checks.results = []
    const restored = new TurnProgress()
    restored.restore(saved)

    expect(restored.reserveCheck(call('npm run typecheck'), workspace(), 8)).toMatchObject({
      kind: 'blocked', message: expect.stringContaining('prior result is unavailable'),
    })
  })
})

describe('recovery hint', () => {
  it('sends the specific hints with one short closing line, not generic search advice', () => {
    const progress = new TurnProgress()
    reserve(progress, 'npm test | tail -5')
    progress.observe(call('npm test'), 'execute', { success: false, content: 'FAIL' })
    reserve(progress, 'npm test | tail -5')
    progress.observe(call('npm test'), 'execute', { success: false, content: 'FAIL' })
    reserve(progress, 'npm test | tail -5')
    const hint = progress.takeRecovery('normal', false).hint
    expect(hint).toMatch(/^\[Loop recovery\]/)
    expect(hint).not.toContain('Recent reads returned no new information')
    expect(hint.split('\n').at(-1)).toBe('If blocked, state the concrete missing information; do not invent changes to satisfy this reminder.')
    expect(new TurnProgress().takeRecovery('normal', false).hint).toBe('')
  })
})
