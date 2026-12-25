import { describe, expect, it } from 'vitest'
import type { ImageRef, ModelMessage } from '../contracts/model.js'
import { estimateMessagesTokens, estimateTokens } from '../prompts/composer.js'
import { compactMessages } from '../sessions/compaction.js'
import { parseWorkingSummary } from '../sessions/summary.js'
import { compactInTask } from './in-task-compaction.js'
import { estimateRequestTokens, requestBudget, requestMessages } from './request-context.js'
import { buildTaskSummary } from './task-summary.js'

const image = (name: string, width = 100, height = 75): ImageRef => ({ sha256: 'a'.repeat(64), mediaType: 'image/png', width, height, bytes: 1, name })
const big = (name: string) => image(name, 3000, 3000)
const system: ModelMessage = { role: 'system', content: 's' }
const goal: ModelMessage = { role: 'user', content: 'Check the page', images: [image('user.png')] }
const view = (i: number, ...images: ImageRef[]): ModelMessage[] => [
  { role: 'assistant', content: '', toolCalls: [{ id: `v${i}`, name: 'view_image', arguments: { paths: images.map(x => x.name) } }] },
  { role: 'tool', toolCallId: `v${i}`, toolName: 'view_image', toolSuccess: true, content: 'ok' },
  { role: 'user', content: '[Images from tool results]', internal: true, retrievalQuery: '', images },
]
const views = (count: number) => Array.from({ length: count }, (_, i) => view(i, image(`t${i}.png`))).flat()
const sentImages = (messages: ModelMessage[]) => messages.flatMap(m => m.role === 'user' ? m.images ?? [] : []).map(x => x.name)
const last = (from: number, to: number) => ['user.png', ...Array.from({ length: to - from }, (_, i) => `t${from + i}.png`)]

describe('images in the request', () => {
  it('keeps images on user messages and counts their tokens', () => {
    const plain = { role: 'user' as const, content: 'x' }
    const pictured = { ...plain, images: [big('a.png')] }
    expect(requestMessages([system, pictured], [], 100_000)[1]).toEqual(pictured)
    expect(estimateRequestTokens([system, pictured], []) - estimateRequestTokens([system, plain], [])).toBeGreaterThanOrEqual(4100)
    expect(estimateMessagesTokens([pictured]) - estimateTokens(JSON.stringify([pictured]))).toBe(4100)
  })

  it.each([[8, 0], [9, 5], [13, 5], [14, 10]])('of %i tool images drops the oldest %i, never the user\'s', (count, dropped) => {
    const sent = requestMessages([system, goal, ...views(count)], [], 100_000)
    expect(sentImages(sent)).toEqual(last(dropped, count))
    const notes = sent.filter(m => m.content.includes('no longer shown'))
    expect(notes).toHaveLength(dropped)
    if (dropped) expect(notes[0].content).toContain('t0.png')
  })

  it('sends images as text rather than failing when the newest ones do not fit', () => {
    const history = [system, goal, ...view(1, big('a.png'), big('b.png'), big('c.png'), big('d.png'))]
    const sent = requestMessages(history, [], 8192)
    expect(estimateMessagesTokens(sent)).toBeLessThanOrEqual(requestBudget(8192))
    expect(sentImages(sent)).toEqual(['user.png'])
    expect(sent.at(-1)!.content).toContain('d.png')
  })

  it('gives up the images of the task itself only when nothing else helps', () => {
    const task: ModelMessage = { role: 'user', content: 'Compare', images: ['a', 'b', 'c', 'd'].map(big) }
    const sent = requestMessages([system, task], [], 8192)
    expect(sentImages(sent)).toEqual([])
    expect(sent.at(-1)!.content).toContain('Compare')
    expect(sent.at(-1)!.content).toContain('[image d no longer shown')
  })
})

describe('images in compaction', () => {
  it('masks images outside the recent window of a running task', () => {
    const history = [system, goal, ...Array.from({ length: 4 }, (_, i) => view(i, big(`t${i}.png`))).flat()]
    const out = compactInTask({ history, budgetTokens: 18_000, tools: [], pinnedCallIds: new Set(), summarize: () => 'S' })!
    expect(out.removed).toBe(0)
    expect(sentImages(out.body)).toEqual(['user.png', 't3.png'])
    expect(out.afterTokens).toBeLessThan(out.beforeTokens)
  })

  it('names removed images in both summaries, also when a summary is compacted again', () => {
    const text = buildTaskSummary({ goal: 'g', removed: view(1, image('home.png'), image('form.png')) })
    expect(text).toContain('Images seen:\n- home.png\n- form.png')
    const again: ModelMessage = { role: 'user', content: text, internal: true, retrievalQuery: '' }
    expect(buildTaskSummary({ goal: 'g', removed: [again] })).toContain('- home.png')

    const between = compactMessages([system, goal, ...view(1, image('home.png')), again, { role: 'assistant', content: 'x'.repeat(400) }], 110)
    expect(between.compacted).toBe(true)
    const summary = between.messages[1].content
    expect(summary).toContain('Images: user.png, home.png, form.png')
    expect(parseWorkingSummary(summary)?.images).toEqual(['user.png', 'home.png', 'form.png'])
  })

  it('counts images when deciding what to keep between turns', () => {
    const result = compactMessages([system, goal, ...view(1, big('a.png')), { role: 'user', content: 'next' }], 1000)
    expect(sentImages(result.messages)).toEqual([])
  })
})
