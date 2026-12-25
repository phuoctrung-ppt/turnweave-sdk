import { describe, expect, it } from 'vitest'
import { initialTranscript, reduceTranscript, summarizeArgs, type TranscriptState } from './transcript.js'

function run(actions: Parameters<typeof reduceTranscript>[1][]): TranscriptState {
  return actions.reduce((state, action) => reduceTranscript(state, action), initialTranscript)
}

describe('transcript reducer', () => {
  it('keeps AI tool preambles separate from muted system progress', () => {
    const state = run([
      { type: 'event', event: { type: 'progress', message: 'I will inspect the file.', source: 'assistant' } as import('@turnweave/coding/agent/events.js').AgentEvent, at: 0 },
      { type: 'event', event: { type: 'progress', message: 'Auto-approved read' }, at: 1 },
    ])
    expect(state.log.map(block => block.kind)).toEqual(['assistant', 'system'])
  })
  it('shows each image the model gets to see', () => {
    const state = run([{ type: 'event', event: { type: 'image-attached', name: 'home.png', width: 1440, height: 900, tokens: 1728, source: 'prompt' }, at: 0 }])
    expect(state.log).toEqual([{ id: 0, kind: 'system', text: 'Attached home.png · 1440×900 · about 1,728 tokens' }])
  })

  it('appends streamed text as one assistant block when a tool call starts', () => {
    const state = run([
      { type: 'event', event: { type: 'text-delta', text: 'Đang đọc ' }, at: 0 },
      { type: 'event', event: { type: 'text-delta', text: 'file' }, at: 0 },
      {
        type: 'event',
        event: { type: 'tool-call', call: { id: 'c1', name: 'read_file', arguments: { path: 'a.ts' } } },
        at: 10,
      },
    ])

    expect(state.log).toEqual([{ id: 0, kind: 'assistant', text: 'Đang đọc file' }])
    expect(state.streaming).toBe('')
    expect(state.running).toEqual([{ id: 'c1', name: 'read_file', summary: 'a.ts', input: '{\n  "path": "a.ts"\n}', startedAt: 10 }])
  })

  it('moves a finished tool call from running to an immutable log line', () => {
    const state = run([
      { type: 'event', event: { type: 'tool-call', call: { id: 'c1', name: 'list_dir', arguments: { path: '.' } } }, at: 0 },
      {
        type: 'event',
        event: { type: 'tool-result', toolCallId: 'c1', toolName: 'list_dir', content: 'a/\nb.ts\n\nc.ts', success: true },
        at: 5,
      },
    ])

    expect(state.running).toEqual([])
    expect(state.log).toEqual([
      { id: 0, kind: 'tool', name: 'list_dir', summary: '.', input: '{\n  "path": "."\n}', ok: true, resultLines: 3, firstLine: 'a/', output: 'a/\nb.ts\n\nc.ts' },
    ])
  })

  it('keeps failed tool results as errors with their first line', () => {
    const state = run([
      { type: 'event', event: { type: 'tool-call', call: { id: 'c1', name: 'run_command', arguments: { command: 'npm test' } } }, at: 0 },
      {
        type: 'event',
        event: { type: 'tool-result', toolCallId: 'c1', toolName: 'run_command', content: 'Lỗi (timeout)\nchi tiết', success: false },
        at: 5,
      },
    ])

    expect(state.log[0]).toMatchObject({ kind: 'tool', ok: false, summary: 'npm test', firstLine: 'Lỗi (timeout)', output: 'Lỗi (timeout)\nchi tiết' })
  })

  it('keeps the full shell command on the tool block so it can be expanded later', () => {
    const command = `npm test -- --reporter=verbose ${'x'.repeat(120)}`
    const state = run([
      { type: 'event', event: { type: 'tool-call', call: { id: 'c1', name: 'run_command', arguments: { command } } }, at: 0 },
      { type: 'event', event: { type: 'tool-result', toolCallId: 'c1', toolName: 'run_command', content: 'ok', success: true }, at: 5 },
    ])
    expect(state.log[0]).toMatchObject({ kind: 'tool', input: command })
    expect(state.log[0].kind === 'tool' && state.log[0].summary.length).toBeLessThan(command.length)
  })

  it('never mutates blocks already committed to the log', () => {
    const first = run([{ type: 'push', kind: 'user', text: 'xin chào' }])
    const committed = first.log[0]
    const next = reduceTranscript(first, { type: 'event', event: { type: 'text-delta', text: 'chào' }, at: 0 })
    const done = reduceTranscript(next, { type: 'flush' })

    expect(committed).toEqual({ id: 0, kind: 'user', text: 'xin chào' })
    expect(done.log).toHaveLength(2)
    expect(done.log[1]).toEqual({ id: 1, kind: 'assistant', text: 'chào' })
  })

  it('flushes streamed text before pushing a system or error line', () => {
    const state = run([
      { type: 'event', event: { type: 'text-delta', text: 'một phần' }, at: 0 },
      { type: 'push', kind: 'error', text: 'mất kết nối' },
    ])

    expect(state.log.map(block => block.kind)).toEqual(['assistant', 'error'])
    expect(state.streaming).toBe('')
  })

  it('clears child logs while preserving the main transcript and scrollback', () => {
    const before = run([
      { type: 'push', kind: 'user', text: 'main history' },
      { type: 'event', event: { type: 'text-delta', text: 'main streaming' }, at: 0 },
      { type: 'event', event: { type: 'tool-call', call: { id: 'main-tool', name: 'read_file', arguments: { path: 'main.ts' } } }, at: 1 },
      { type: 'event', event: { type: 'subagent-event', childId: 'old-child', agentType: 'explorer', task: 'old task', status: 'running', event: { type: 'text-delta', text: 'private child' } }, at: 2 },
    ])
    const after = reduceTranscript(before, { type: 'clear-children' })
    expect(after.children).toEqual({})
    expect(before.children['old-child']).toBeDefined()
    expect(after.log).toBe(before.log)
    expect(after.streaming).toBe(before.streaming)
    expect(after.running).toBe(before.running)
    expect(after.nextId).toBe(before.nextId)
  })

  it('ignores usage events so they do not change the transcript', () => {
    const before = run([{ type: 'push', kind: 'system', text: 'ok' }])
    const after = reduceTranscript(before, {
      type: 'event',
      event: { type: 'usage', usage: { inputTokens: 1, outputTokens: 2 } as never },
      at: 0,
    })
    expect(after).toBe(before)
  })

  it('renders workflow start with its permission mode', () => {
    const state = run([{
      type: 'event',
      event: {
        type: 'workflow-start',
        workflow: 'plan',
        skill: { name: 'plan', qualifiedName: 'plan', scope: 'bundled' },
        mode: 'plan',
      },
      at: 0,
    }])

    expect(state.log[0]).toMatchObject({ kind: 'system', text: expect.stringContaining('read-only') })
  })
})

describe('summarizeArgs', () => {
  it('keeps child text and tools out of the main conversation', () => {
    const before = reduceTranscript(initialTranscript, { type: 'event', event: { type: 'text-delta', text: 'main text' }, at: 0 })
    const after = reduceTranscript(before, { type: 'event', event: { type: 'subagent-event', childId: 'child-1', agentType: 'explorer', task: 'find files', status: 'running', pid: 12345, event: { type: 'text-delta', text: 'private child text' } }, at: 1 })
    expect(after).toBeDefined()
    expect(after.streaming).toBe('main text')
    expect(JSON.stringify(after.log)).not.toContain('private child text')
    expect(after.children['child-1'].transcript.streaming).toBe('private child text')
    const tool = reduceTranscript(after, { type: 'event', event: { type: 'subagent-event', childId: 'child-1', agentType: 'explorer', task: 'find files', status: 'running', event: { type: 'tool-result', toolCallId: 'read-1', toolName: 'read_file', success: true, content: 'PRIVATE_TOOL_OUTPUT' } }, at: 2 })
    expect(tool.streaming).toBe('main text')
    expect(tool.running).toEqual([])
    expect(JSON.stringify(tool.log)).not.toContain('PRIVATE_TOOL_OUTPUT')
    expect(tool.children['child-1'].transcript.log.at(-1)).toMatchObject({ kind: 'tool', output: 'PRIVATE_TOOL_OUTPUT' })
  })

  it('prefers the most identifying argument', () => {
    expect(summarizeArgs({ path: 'src/a.ts', offset: 1 })).toBe('src/a.ts')
    expect(summarizeArgs({ command: 'npm test' })).toBe('npm test')
    expect(summarizeArgs({ pattern: 'TODO' })).toBe('TODO')
  })

  it('falls back to compact JSON and clips long values', () => {
    expect(summarizeArgs({ a: 1 })).toBe('{"a":1}')
    expect(summarizeArgs({ a: 'x'.repeat(200) }).length).toBeLessThanOrEqual(90)
  })
})

it('keeps lifecycle phase progress separate from accepted answer text', () => {
  const state = reduceTranscript(initialTranscript, { type: 'event', event: { type: 'loop-phase', taskId: 'task', requestId: 'verify', phase: 'verifying' }, at: 0 })
  expect(state).toMatchObject({ phase: 'verifying', streaming: '', log: [] })
})

describe('loop stop', () => {
  it('shows the held-back draft, labelled unverified, after the stop line', () => {
    const state = run([{ type: 'event', event: { type: 'loop-stopped', reason: 'no_progress', iteration: 12, toolCallCount: 18, draft: 'the answer' }, at: 0 }])
    expect(state.log.map(block => block.kind)).toEqual(['system', 'system', 'assistant'])
    expect(state.log[1]).toMatchObject({ text: expect.stringContaining('unverified') })
    expect(state.log[2]).toMatchObject({ text: 'the answer' })
  })

  it('shows only the stop line when there is no draft', () => {
    const state = run([{ type: 'event', event: { type: 'loop-stopped', reason: 'timeout', iteration: 1, toolCallCount: 0 }, at: 0 }])
    expect(state.log).toHaveLength(1)
  })
})
