import { describe, expect, it } from 'vitest'
import type { ModelMessage } from '../contracts/model.js'
import { requestMessages } from './request-context.js'
import { compactInTask, countUnits } from './in-task-compaction.js'

const sys: ModelMessage = { role: 'system', content: 's' }
const goal: ModelMessage = { role: 'user', content: 'Build the page' }
const phase: ModelMessage = { role: 'user', content: '[Loop phase: execution]\nwork', internal: true, retrievalQuery: '' }
const exchange = (i: number, size: number): ModelMessage[] => [
  { role: 'assistant', content: '', toolCalls: [{ id: `r${i}`, name: 'read_file', arguments: { path: `f${i}.ts` } }] },
  { role: 'tool', toolCallId: `r${i}`, toolName: 'read_file', toolSuccess: true, content: 'x'.repeat(size) },
]
const base = { budgetTokens: 10_000, tools: [], pinnedCallIds: new Set<string>(), summarize: () => 'S' }

describe('compactInTask', () => {
  it('does nothing under the threshold', () => {
    expect(compactInTask({ ...base, history: [sys, goal, ...exchange(1, 100)] })).toBeUndefined()
  })

  it('masks old outputs first and keeps tool pairs and the recent window', () => {
    const history = [sys, goal, ...Array.from({ length: 12 }, (_, i) => exchange(i, 3_000)).flat()]
    const out = compactInTask({ ...base, history })!
    expect(out.masked).toBeGreaterThan(0)
    expect(out.removed).toBe(0)
    expect(out.beforeTokens).toBeGreaterThan(8_000)
    expect(out.afterTokens).toBeLessThanOrEqual(4_000)
    expect(out.body.at(-1)).toBe(history.at(-1))
    expect(out.body[0]).toBe(goal)
    const masked = out.body.find(m => m.role === 'tool' && m.toolCallId === 'r0')
    expect(masked?.content).toContain('read_file f0.ts')
    const ids = out.body.flatMap(m => m.role === 'assistant' ? m.toolCalls?.map(c => c.id) ?? [] : [])
    expect(ids.every(id => out.body.some(m => m.role === 'tool' && m.toolCallId === id))).toBe(true)
  })

  it('keeps pinned evidence outputs verbatim', () => {
    const history = [sys, goal, ...Array.from({ length: 12 }, (_, i) => exchange(i, 3_000)).flat()]
    const out = compactInTask({ ...base, history, pinnedCallIds: new Set(['r0']) })!
    expect(out.body).toContain(history.find(m => m.role === 'tool' && m.toolCallId === 'r0'))
  })

  it('does not mask short outputs', () => {
    const history = [sys, goal, ...exchange(99, 150), ...Array.from({ length: 12 }, (_, i) => exchange(i, 3_000)).flat()]
    const out = compactInTask({ ...base, history })!
    expect(out.body).toContain(history[3])
  })

  it('summarizes the oldest exchanges when masking is not enough', () => {
    // write_file arguments are not tool outputs, so masking cannot shrink them.
    const writes = Array.from({ length: 12 }, (_, i): ModelMessage[] => [
      { role: 'assistant', content: '', toolCalls: [{ id: `w${i}`, name: 'write_file', arguments: { path: `f${i}.ts`, content: 'n'.repeat(3_000) } }] },
      { role: 'tool', toolCallId: `w${i}`, toolName: 'write_file', toolSuccess: true, content: 'ok' },
    ])
    const notes = writes.flat()
    const history = [sys, goal, phase, ...notes]
    let given: readonly ModelMessage[] = []
    const out = compactInTask({ ...base, history, summarize: removed => { given = removed; return 'SUMMARY' } })!
    expect(out.removed).toBeGreaterThan(0)
    expect(given[0]).toBe(notes[0])
    expect(out.body.slice(0, 3)).toEqual([goal, phase, { role: 'user', content: 'SUMMARY', internal: true, retrievalQuery: '' }])
    expect(out.body.at(-1)).toBe(notes.at(-1))
    expect(out.afterTokens).toBeLessThanOrEqual(4_000)
  })

  it('inserts one summary even when a pinned exchange splits the removed ones', () => {
    const write = (i: number): ModelMessage[] => [
      { role: 'assistant', content: '', toolCalls: [{ id: `w${i}`, name: 'write_file', arguments: { path: `f${i}.ts`, content: 'n'.repeat(3_000) } }] },
      { role: 'tool', toolCallId: `w${i}`, toolName: 'write_file', toolSuccess: true, content: 'ok' },
    ]
    const history = [sys, goal, ...write(0), ...write(1), ...exchange(50, 300), ...Array.from({ length: 10 }, (_, i) => write(i + 2)).flat()]
    const out = compactInTask({ ...base, history, pinnedCallIds: new Set(['r50']) })!
    expect(out.body.filter(m => m.content === 'S')).toHaveLength(1)
    expect(out.body).toContain(history.find(m => m.role === 'tool' && m.toolCallId === 'r50'))
  })

  it('never returns a result larger than the history it replaces', () => {
    // Every output is pinned evidence and only small messages are removable: a summary would add size.
    const history = [sys, goal, { role: 'assistant' as const, content: 'short note' }, ...Array.from({ length: 12 }, (_, i) => exchange(i, 3_000)).flat()]
    const pinned = new Set(Array.from({ length: 12 }, (_, i) => `r${i}`))
    const out = compactInTask({ ...base, history, pinnedCallIds: pinned, summarize: () => 's'.repeat(6_000) })
    if (out) expect(out.afterTokens).toBeLessThan(out.beforeTokens)
  })

  it('counts assistant messages with their tool results as one unit', () => {
    expect(countUnits([sys, goal, ...exchange(1, 10), ...exchange(2, 10), phase])).toBe(4)
  })

  it('never removes a message it is told to keep', () => {
    const plan: ModelMessage = { role: 'assistant', content: 'the accepted plan' }
    const writes = Array.from({ length: 12 }, (_, i): ModelMessage[] => [
      { role: 'assistant', content: '', toolCalls: [{ id: `w${i}`, name: 'write_file', arguments: { path: `f${i}.ts`, content: 'n'.repeat(3_000) } }] },
      { role: 'tool', toolCallId: `w${i}`, toolName: 'write_file', toolSuccess: true, content: 'ok' },
    ]).flat()
    const out = compactInTask({ ...base, history: [sys, goal, plan, phase, ...writes], keep: message => message === plan })!
    expect(out.removed).toBeGreaterThan(0)
    expect(out.body.slice(0, 3)).toEqual([goal, plan, phase])
  })

  it('does not treat masked skills as repeated loads', () => {
    const skill = (i: number): ModelMessage[] => [
      { role: 'assistant', content: '', toolCalls: [{ id: `s${i}`, name: 'load_skill', arguments: { name: `skill-${i}` } }] },
      { role: 'tool', toolCallId: `s${i}`, toolName: 'load_skill', toolSuccess: true, content: `${i}`.repeat(3_000) },
    ]
    const out = compactInTask({ ...base, history: [sys, goal, ...skill(1), ...skill(2), ...Array.from({ length: 12 }, (_, i) => exchange(i, 3_000)).flat()] })!
    const sent = requestMessages([sys, ...out.body], [], 1_000_000).map(m => m.content).join('\n')
    expect(sent).toContain('load_skill skill-1')
    expect(sent).toContain('load_skill skill-2')
  })

  it('does not point a repeated skill at a masked copy', () => {
    const load = (id: string): ModelMessage[] => [
      { role: 'assistant', content: '', toolCalls: [{ id, name: 'load_skill', arguments: { name: 'ui' } }] },
      { role: 'tool', toolCallId: id, toolName: 'load_skill', toolSuccess: true, content: 'k'.repeat(3_000) },
    ]
    const out = compactInTask({ ...base, history: [sys, goal, ...load('a'), ...load('b'), ...Array.from({ length: 12 }, (_, i) => exchange(i, 3_000)).flat()] })!
    const sent = requestMessages([sys, ...out.body], [], 1_000_000).map(m => m.content).join('\n')
    expect(sent).not.toContain('use that result')
  })
})
