import { appendFile, mkdtemp, readFile, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { JsonlSessionStore } from './store.js'
import { compactMessages } from './compaction.js'
import type { ModelMessage } from '../contracts/model.js'

describe('JsonlSessionStore', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'session-store-'))
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('reloads conversation and summed usage after restart', async () => {
    const store = new JsonlSessionStore(dir)
    await store.append('s1', { type: 'session-start', at: 't0' })
    await store.append('s1', { type: 'message', message: { role: 'user', content: 'hi' } })
    await store.append('s1', { type: 'message', message: { role: 'assistant', content: 'hello' } })
    await store.append('s1', { type: 'usage', usage: { inputTokens: 10, outputTokens: 4 } })
    await store.append('s1', { type: 'usage', usage: { inputTokens: 5, outputTokens: 2 } })

    const state = await new JsonlSessionStore(dir).load('s1')

    expect(state.status).toBe('active')
    expect(state.messages).toEqual([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello' },
    ])
    expect(state.usage).toEqual({ inputTokens: 15, outputTokens: 6 })
  })

  it('replays cache usage counters while remaining compatible with old usage journal records', async () => {
    const store = new JsonlSessionStore(dir)
    await store.append('s1', { type: 'usage', usage: { inputTokens: 100, outputTokens: 5, cacheReadInputTokens: 60, cacheWriteInputTokens: 10 } })
    await store.append('s1', { type: 'usage', usage: { inputTokens: 20, outputTokens: 2 } })

    expect((await store.load('s1')).usage).toEqual({
      inputTokens: 120, outputTokens: 7, cacheReadInputTokens: 60, cacheWriteInputTokens: 10,
    })
  })

  it('keeps a child handoff exactly once when a resumed session is compacted twice', async () => {
    const store = new JsonlSessionStore(dir)
    const initial: ModelMessage[] = [
      { role: 'user', content: 'goal' },
      { role: 'user', content: '[Subagent report]\nAgent: explorer (child-123)\nStatus: completed\nFinding' },
      { role: 'assistant', content: 'x'.repeat(2000) },
      { role: 'user', content: 'recent follow-up' },
    ]
    await store.append('s1', { type: 'loop-checkpoint', messages: initial })

    const first = compactMessages((await store.load('s1')).messages, 20).messages
    await store.append('s1', { type: 'loop-checkpoint', messages: first })
    const resumed = (await store.load('s1')).messages
    const second = compactMessages([...resumed, { role: 'assistant', content: 'y'.repeat(2000) },
      { role: 'user', content: 'another follow-up' }], 20).messages
    const summary = second.find(message => message.role === 'user' && message.content.includes('Compacted'))

    expect(summary?.content.match(/child-123/g)).toHaveLength(1)
  })

  it('keeps usage unknown when the provider never reported it', async () => {
    const store = new JsonlSessionStore(dir)
    await store.append('s1', { type: 'message', message: { role: 'user', content: 'hi' } })

    const state = await store.load('s1')

    expect(state.usage).toEqual({ inputTokens: undefined, outputTokens: undefined })
  })

  it('does not re-run a tool whose start was journaled without a result', async () => {
    const store = new JsonlSessionStore(dir)
    await store.append('s1', {
      type: 'message',
      message: {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'c1', name: 'write_file', arguments: { path: 'a.ts' } }],
      },
    })
    await store.append('s1', { type: 'tool-started', callId: 'c1', toolName: 'write_file', at: 't1' })

    const state = await store.load('s1')

    expect(state.interruptedTools).toEqual([{ callId: 'c1', toolName: 'write_file' }])
    const result = state.messages.find(m => m.role === 'tool')
    expect(result).toMatchObject({ role: 'tool', toolCallId: 'c1', toolName: 'write_file', toolSuccess: false, toolCompletionUnknown: true })
    expect(result?.content).toContain('Do not re-run')
  })

  it('restores a finished tool result and clears it from interrupted list', async () => {
    const store = new JsonlSessionStore(dir)
    await store.append('s1', { type: 'tool-started', callId: 'c1', toolName: 'read_file', at: 't1' })
    await store.append('s1', {
      type: 'tool-finished',
      callId: 'c1',
      toolName: 'read_file',
      success: true,
      content: 'file body',
      at: 't2',
    })

    const state = await store.load('s1')

    expect(state.interruptedTools).toEqual([])
    expect(state.messages).toEqual([
      { role: 'tool', toolCallId: 'c1', toolName: 'read_file', content: 'file body', toolSuccess: true },
    ])
  })

  it('loads the session when the last line was cut off mid-write', async () => {
    const store = new JsonlSessionStore(dir)
    await store.append('s1', { type: 'message', message: { role: 'user', content: 'hi' } })
    await appendFile(join(dir, 's1.jsonl'), '{"type":"message","mess')

    const state = await store.load('s1')

    expect(state.messages).toEqual([{ role: 'user', content: 'hi' }])
    expect(state.truncatedTail).toBe(true)
  })

  it('never writes configured credentials to the journal', async () => {
    const store = new JsonlSessionStore(dir, { secrets: ['sk-secret-123'] })
    await store.append('s1', { type: 'message', message: { role: 'user', content: 'key sk-secret-123' } })

    const raw = await readFile(join(dir, 's1.jsonl'), 'utf8')

    expect(raw).not.toContain('sk-secret-123')
    expect(raw).toContain('[REDACTED]')
  })

  it('keeps histories of two sessions separate', async () => {
    const store = new JsonlSessionStore(dir)
    await store.append('s1', { type: 'message', message: { role: 'user', content: 'alpha' } })
    await store.append('s2', { type: 'message', message: { role: 'user', content: 'beta' } })

    expect((await store.load('s1')).messages).toEqual([{ role: 'user', content: 'alpha' }])
    expect((await store.load('s2')).messages).toEqual([{ role: 'user', content: 'beta' }])
  })

  it('reports status ended after a session-end event', async () => {
    const store = new JsonlSessionStore(dir)
    await store.append('s1', { type: 'session-start', at: 't0' })
    await store.append('s1', { type: 'session-end', at: 't1' })

    expect((await store.load('s1')).status).toBe('ended')
  })

  it('returns an empty new session when nothing was journaled', async () => {
    const state = await new JsonlSessionStore(dir).load('missing')

    expect(state).toMatchObject({ sessionId: 'missing', status: 'new', messages: [], interruptedTools: [] })
  })

  it('rejects session IDs that could escape the sessions directory', async () => {
    const store = new JsonlSessionStore(dir)

    await expect(store.append('../escape', { type: 'session-start', at: 't' })).rejects.toThrow('Invalid session ID')
  })
})

it('replays atomic lifecycle checkpoints without exposing rejected candidates or replaying pending calls', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loop-store-'))
  try {
    const store = new JsonlSessionStore(dir)
    const messages: import('../contracts/model.js').ModelMessage[] = [
      { role: 'user', content: 'task' },
      { role: 'assistant', content: 'unverified', internal: true },
      { role: 'assistant', content: '', internal: true, toolCalls: [{ id: 'pending', name: 'write_file', arguments: {} }] },
    ]
    await store.append('loop', { type: 'loop-checkpoint', messages, snapshot: undefined })
    const state = await store.load('loop')
    expect(state.messages.filter(m => m.role === 'assistant' && !m.internal)).toEqual([])
    expect(state.interruptedTools).toEqual([{ callId: 'pending', toolName: 'write_file' }])
    expect(state.messages.at(-1)).toMatchObject({ role: 'tool', toolCallId: 'pending', toolCompletionUnknown: true })
    await store.append('loop', { type: 'loop-checkpoint', messages: state.messages, snapshot: undefined })
    expect((await store.load('loop')).interruptedTools).toEqual([])
  } finally { await rm(dir, { recursive: true, force: true }) }
})
