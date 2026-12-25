import { describe, it, expect } from 'vitest'
import type { ModelMessage } from '../contracts/model.js'
import { estimateRequestTokens, requestBudget, requestMessages } from './request-context.js'
import { estimateTokens } from '../prompts/composer.js'

describe('request context projection', () => {
  it('can continue after an oversized earlier assistant answer without trimming the new user goal', () => {
    const sent = requestMessages([
      { role: 'system', content: 'system' }, { role: 'user', content: 'old question' },
      { role: 'assistant', content: 'prior explanation '.repeat(10000) },
      { role: 'user', content: 'Now implement the fix' },
    ], [], 8192)
    expect(sent).toContainEqual({ role: 'user', content: 'Now implement the fix' })
    expect(estimateTokens(JSON.stringify(sent)) + estimateTokens('[]')).toBeLessThanOrEqual(7168)
  })

  it('keeps retained messages in chronological order around a pinned task', () => {
    const history: ModelMessage[] = [
      { role: 'system', content: 'system' },
      { role: 'user', content: 'old task' },
      { role: 'assistant', content: 'x'.repeat(40000) },
      { role: 'assistant', content: 'previous result' },
      { role: 'user', content: 'new task' },
      { role: 'assistant', content: 'current observation' },
    ]
    const sent = requestMessages(history, [], 8192)
    expect(sent.slice(-3).map(message => message.content)).toEqual(['previous result', 'new task', 'current observation'])
  })

  it('carries interrupted mutation uncertainty through compaction so it is not mistaken for a safe retry', () => {
    const history: ModelMessage[] = [
      { role: 'system', content: 'system' }, { role: 'user', content: 'fix file' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'edit', name: 'str_replace', arguments: { path: 'important.ts' } }] },
      { role: 'tool', toolCallId: 'edit', toolName: 'str_replace', content: 'interrupted', toolSuccess: false, toolCompletionUnknown: true },
    ]
    for (let i = 0; i < 20; i++) history.push(
      { role: 'assistant', content: '', toolCalls: [{ id: `read-${i}`, name: 'read_file', arguments: { path: `${i}.ts` } }] },
      { role: 'tool', toolCallId: `read-${i}`, toolName: 'read_file', content: 'x'.repeat(4000), toolSuccess: true })
    const summary = requestMessages(history, [], 8192).find(message => message.content.startsWith('[Earlier context'))!.content
    expect(summary).toContain('important.ts')
    expect(summary).toContain('completion unknown')
    expect(summary).toContain('inspect state before retry')
  })

  it('accounts for JSON escaping when clipping a large tool result', () => {
    const history: ModelMessage[] = [
      { role: 'system', content: 'system' }, { role: 'user', content: 'fix file' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'r', name: 'read_file', arguments: { path: 'file' } }] },
      { role: 'tool', toolCallId: 'r', toolName: 'read_file', content: `HEADER\n${'\n'.repeat(90000)}TAIL` },
    ]
    const sent = requestMessages(history, [], 8192)
    expect(estimateTokens(JSON.stringify(sent)) + estimateTokens('[]')).toBeLessThanOrEqual(7168)
    expect(sent.at(-1)?.content).toContain('HEADER')
    expect(sent.at(-1)?.content).toContain('TAIL')
  })
})

describe('superseded runtime prompts', () => {
  const phase = (stage: string, data: string): ModelMessage => ({ role: 'user', content: `[Loop phase: ${stage}]\nLong instructions...\n[Phase data]\n${data}`, internal: true })
  const repair = (text: string): ModelMessage => ({ role: 'user', content: `[Runtime correction] ${text}`, internal: true })

  it('sends only the latest phase prompt in full and stubs earlier ones and their corrections', () => {
    const history: ModelMessage[] = [
      { role: 'system', content: 'system' },
      { role: 'user', content: 'question' },
      phase('preparation', '{"a":1}'),
      { role: 'assistant', content: 'not json', internal: true },
      repair('fix the JSON'),
      { role: 'assistant', content: '{"goal":"g"}', internal: true },
      phase('execution', '{"b":2}'),
      { role: 'assistant', content: 'candidate', internal: true },
      phase('verify', '{"c":3}'),
      { role: 'assistant', content: 'bad', internal: true },
      repair('return the verdict JSON'),
    ]
    const sent = requestMessages(history, [], 100_000).map(message => message.content)
    expect(sent).toEqual([
      'system', 'question',
      '[Loop phase: preparation] (earlier phase prompt omitted)', 'not json', '[Runtime correction] (omitted)', '{"goal":"g"}',
      '[Loop phase: execution] (earlier phase prompt omitted)', 'candidate',
      '[Loop phase: verify]\nLong instructions...\n[Phase data]\n{"c":3}', 'bad', '[Runtime correction] return the verdict JSON',
    ])
  })

  it('leaves user messages that only look like phase prompts alone', () => {
    const history: ModelMessage[] = [
      { role: 'system', content: 'system' },
      { role: 'user', content: '[Loop phase: execution] typed by the user' },
      phase('execution', '{}'),
    ]
    expect(requestMessages(history, [], 100_000)[1].content).toBe('[Loop phase: execution] typed by the user')
  })
})

describe('runtime hint placement', () => {
  it('puts the hint before a trailing runtime prompt so the instruction stays last', () => {
    const history: ModelMessage[] = [
      { role: 'system', content: 'system' }, { role: 'user', content: 'question' },
      { role: 'user', content: '[Loop phase: execution]\nDo it', internal: true },
    ]
    expect(requestMessages(history, [], 100_000, 'HINT').map(m => m.content)).toEqual(['system', 'question', 'HINT', '[Loop phase: execution]\nDo it'])
  })

  it('keeps the hint last after tool results and after a plain user message', () => {
    const afterTool: ModelMessage[] = [
      { role: 'system', content: 'system' }, { role: 'user', content: 'q' },
      { role: 'assistant', content: '', toolCalls: [{ id: 't', name: 'read_file', arguments: {} }] },
      { role: 'tool', content: 'out', toolCallId: 't', toolName: 'read_file' },
    ]
    expect(requestMessages(afterTool, [], 100_000, 'HINT').at(-1)?.content).toBe('HINT')
    expect(requestMessages([{ role: 'system', content: 's' }, { role: 'user', content: 'q' }], [], 100_000, 'HINT').at(-1)?.content).toBe('HINT')
  })
})

describe('superseded file reads', () => {
  const sha = (c: string) => c.repeat(64)
  const read = (id: string, path: string, start: number, end: number, hash: string, body = 'body'): ModelMessage[] => [
    { role: 'assistant', content: '', toolCalls: [{ id, name: 'read_file', arguments: { path } }] },
    { role: 'tool', toolCallId: id, toolName: 'read_file', content: `=== ${path} (lines ${start}-${end} / 200, sha256 ${hash}) ===\n${body}`, toolSuccess: true },
  ]
  const contentOf = (sent: ModelMessage[], id: string) => sent.find(m => m.role === 'tool' && m.toolCallId === id)!.content

  it('points an older read to a later read that covers the same lines, and leaves the history unchanged', () => {
    const history: ModelMessage[] = [{ role: 'system', content: 'system' }, { role: 'user', content: 'task' },
      ...read('r1', 'src/a.ts', 10, 40, sha('a'), 'old body'), ...read('r2', 'src/a.ts', 1, 120, sha('b'), 'new body')]
    const sent = requestMessages(history, [], 100000)
    expect(contentOf(sent, 'r1')).toBe('[src/a.ts lines 10-40: superseded by a later read of the same lines (tool call r2); use that result.]')
    expect(contentOf(sent, 'r2')).toContain('new body')
    expect(history[3].content).toContain('old body')
  })

  it('keeps reads of other ranges or files, failed reads, and reads followed only by an edit', () => {
    const history: ModelMessage[] = [{ role: 'system', content: 'system' }, { role: 'user', content: 'task' },
      ...read('r1', 'src/a.ts', 1, 80, sha('a')), ...read('r2', 'src/a.ts', 50, 120, sha('a')),
      ...read('r3', 'src/b.ts', 1, 10, sha('c')),
      { role: 'assistant', content: '', toolCalls: [{ id: 'e1', name: 'str_replace', arguments: { path: 'src/b.ts' } }] },
      { role: 'tool', toolCallId: 'e1', toolName: 'str_replace', content: 'Replaced text successfully in src/b.ts', toolSuccess: true },
      { role: 'assistant', content: '', toolCalls: [{ id: 'r4', name: 'read_file', arguments: { path: 'src/a.ts' } }] },
      { role: 'tool', toolCallId: 'r4', toolName: 'read_file', content: `=== src/a.ts (lines 1-200 / 200, sha256 ${sha('a')}) ===\nx`, toolSuccess: false }]
    const sent = requestMessages(history, [], 100000)
    for (const id of ['r1', 'r2', 'r3']) expect(contentOf(sent, id)).toContain('body')
  })
})

it('points an earlier load of the same skill to the later identical load', () => {
  const load = (id: string, body: string): ModelMessage[] => [
    { role: 'assistant', content: '', toolCalls: [{ id, name: 'load_skill', arguments: { name: 'deploy' } }] },
    { role: 'tool', toolCallId: id, toolName: 'load_skill', content: body, toolSuccess: true }]
  const history: ModelMessage[] = [{ role: 'system', content: 'system' }, { role: 'user', content: 'task' },
    ...load('k1', 'deploy body'), ...load('k2', 'other skill body'), ...load('k3', 'deploy body')]
  const sent = requestMessages(history, [], 100000)
  const content = (id: string) => sent.find(m => m.role === 'tool' && m.toolCallId === id)!.content
  expect(content('k1')).toBe('[Skill loaded again later with the same content (tool call k3); use that result.]')
  expect(content('k2')).toBe('other skill body')
  expect(content('k3')).toBe('deploy body')
})

describe('superseded candidate answers', () => {
  const DRAFT = '[Earlier draft answer, superseded by a later one.]'
  const VERDICT = '[Earlier verdict, superseded.]'
  const phase = (stage: string): ModelMessage => ({ role: 'user', content: `[Loop phase: ${stage}]\nDo it`, retrievalQuery: '', internal: true })
  const call = (id: string): ModelMessage[] => [
    { role: 'assistant', content: 'checking', toolCalls: [{ id, name: 'read_file', arguments: { path: 'a.ts' } }] },
    { role: 'tool', toolCallId: id, toolName: 'read_file', content: 'out', toolSuccess: true }]

  it('stubs an earlier candidate of the current turn and keeps the latest one intact, leaving the history unchanged', () => {
    const history: ModelMessage[] = [
      { role: 'system', content: 'system' }, { role: 'user', content: 'task' },
      phase('preparation'), { role: 'assistant', content: '{"goal":"g"}', internal: true },
      phase('execution'), ...call('c1'), { role: 'assistant', content: 'candidate one', internal: true },
      phase('verify'), { role: 'assistant', content: '{"verdict":"fail"}', internal: true },
      phase('execution'), ...call('c2'), { role: 'assistant', content: 'candidate two', internal: true },
      phase('verify'), { role: 'assistant', content: '{"verdict":"pass"}', internal: true },
    ]
    const snapshot = structuredClone(history)
    const sent = requestMessages(history, [], 100_000).map(message => message.content)
    expect(sent).toContain(DRAFT)
    expect(sent).not.toContain('candidate one')
    expect(sent).toContain('candidate two')
    expect(sent).toContain('{"goal":"g"}')
    expect(sent.filter(content => content === VERDICT)).toHaveLength(1)
    expect(sent.at(-1)).toBe('{"verdict":"pass"}')
    expect(sent.filter(content => content === 'checking')).toHaveLength(2)
    expect(history).toEqual(snapshot)
  })

  it('keeps final answers of earlier user turns', () => {
    const history: ModelMessage[] = [
      { role: 'system', content: 'system' },
      { role: 'user', content: 'first question' }, { role: 'assistant', content: 'first answer' },
      { role: 'user', content: 'second question' }, phase('execution'), { role: 'assistant', content: 'second answer', internal: true },
    ]
    const sent = requestMessages(history, [], 100_000).map(message => message.content)
    expect(sent).toContain('first answer')
    expect(sent).toContain('second answer')
    expect(sent).not.toContain(DRAFT)
  })

  it('never stubs assistant messages with tool calls or signed provider state', () => {
    const signed: ModelMessage = { role: 'assistant', content: 'signed candidate', internal: true,
      providerState: { version: 1, provider: 'anthropic', endpoint: 'e', model: 'm', data: [], text: 'signed candidate', toolCalls: [] } }
    const history: ModelMessage[] = [
      { role: 'system', content: 'system' }, { role: 'user', content: 'task' },
      phase('execution'), ...call('c1'), signed,
      phase('execution'), ...call('c2'), { role: 'assistant', content: 'final candidate', internal: true },
    ]
    const sent = requestMessages(history, [], 100_000)
    expect(sent.filter(message => message.role === 'assistant' && message.toolCalls?.length).map(message => message.content)).toEqual(['checking', 'checking'])
    expect(sent.map(message => message.content)).toContain('signed candidate')
    expect(sent.map(message => message.content)).not.toContain(DRAFT)
  })
})

describe('request size', () => {
  it('reserves output space the way requestMessages does', () => {
    expect(requestBudget(200_000)).toBe(198_976)
    expect(requestBudget(2_000)).toBe(1_500)
  })
  it('estimates the untrimmed request requestMessages would send', () => {
    const history: ModelMessage[] = [{ role: 'system', content: 's' }, { role: 'user', content: 'x'.repeat(4000) }]
    const sent = requestMessages(history, [], 1_000_000)
    expect(estimateRequestTokens(history, [])).toBe(Math.ceil(JSON.stringify(sent).length / 4) + estimateTokens('[]'))
  })
})
