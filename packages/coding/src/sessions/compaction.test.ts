import { describe, it, expect } from 'vitest'
import type { ModelMessage } from '../contracts/model.js'
import { compactMessages } from './compaction.js'

const system: ModelMessage = { role: 'system', content: 'system prompt' }

function assertToolPairsIntact(messages: ModelMessage[]): void {
  messages.forEach((msg, i) => {
    if (msg.role === 'tool') {
      const prev = messages[i - 1]
      expect(prev?.role).toBe('assistant')
      expect(prev && prev.role === 'assistant' ? prev.toolCalls?.map(c => c.id) : []).toContain(msg.toolCallId)
    }
    if (msg.role === 'assistant' && msg.toolCalls) {
      for (const call of msg.toolCalls) {
        expect(messages.some(m => m.role === 'tool' && m.toolCallId === call.id)).toBe(true)
      }
    }
  })
}

describe('compactMessages', () => {
  it('leaves a short history unchanged', () => {
    const messages: ModelMessage[] = [system, { role: 'user', content: 'hi' }]

    const result = compactMessages(messages, 1000)

    expect(result.compacted).toBe(false)
    expect(result.messages).toEqual(messages)
  })

  it('keeps the system prompt, the goal and recent messages, and marks the boundary with a version', () => {
    const messages: ModelMessage[] = [
      system,
      { role: 'user', content: 'Mục tiêu: sửa lỗi login' },
      { role: 'assistant', content: 'a'.repeat(2000) },
      { role: 'user', content: 'tiếp tục' },
    ]

    const result = compactMessages(messages, 50)

    expect(result.compacted).toBe(true)
    expect(result.version).toBe('compaction-v2')
    expect(result.messages[0]).toEqual(system)
    expect(result.messages.at(-1)).toEqual({ role: 'user', content: 'tiếp tục' })
    expect(result.messages[1].content).toContain('Goal: Mục tiêu: sửa lỗi login')
  })

  it('keeps decisions and artifact references from compacted messages', () => {
    const messages: ModelMessage[] = [
      system,
      { role: 'user', content: 'goal' },
      { role: 'assistant', content: 'Quyết định: dùng SQLite FTS5\nKết quả lưu tại artifact:abc-1\n' + 'x'.repeat(2000) },
      { role: 'user', content: 'tiếp' },
    ]

    const summary = compactMessages(messages, 50).messages[1].content

    expect(summary).toContain('Quyết định: dùng SQLite FTS5')
    expect(summary).toContain('artifact:abc-1')
  })

  it('never splits a tool call from its result at the budget boundary', () => {
    const messages: ModelMessage[] = [
      system,
      { role: 'user', content: 'goal' },
      { role: 'assistant', content: '', toolCalls: [{ id: 't1', name: 'read_file', arguments: {} }] },
      { role: 'tool', toolCallId: 't1', toolName: 'read_file', content: 'z'.repeat(800) },
      { role: 'assistant', content: 'answer' },
      { role: 'user', content: 'next' },
    ]

    const result = compactMessages(messages, 30)

    expect(result.compacted).toBe(true)
    assertToolPairsIntact(result.messages)
  })

  it('summarizes the latest user objective instead of the first request', () => {
    const messages: ModelMessage[] = [
      system,
      { role: 'user', content: 'initial request' },
      { role: 'assistant', content: 'x'.repeat(2000) },
      { role: 'user', content: 'latest objective' },
      { role: 'assistant', content: 'y'.repeat(2000) },
      { role: 'user', content: 'recent follow-up' },
    ]

    const result = compactMessages(messages, 50)
    const summary = result.messages.find(message => message.role === 'user' && message.content.includes('Compacted'))

    expect(summary?.content).toContain('latest objective')
  })

  it('retains edited file hashes, failed mutations, and child handoffs in the summary', () => {
    const hash = 'a'.repeat(64)
    const messages: ModelMessage[] = [
      system,
      { role: 'user', content: 'goal' },
      { role: 'assistant', content: '', toolCalls: [
        { id: 'edit', name: 'write_file', arguments: { path: 'src/edited.ts' } },
        { id: 'failed', name: 'str_replace', arguments: { path: 'src/failed.ts' } },
      ] },
      { role: 'tool', toolCallId: 'edit', toolName: 'write_file', content: `Wrote src/edited.ts sha256 ${hash}`, toolSuccess: true },
      { role: 'tool', toolCallId: 'failed', toolName: 'str_replace', content: 'replacement failed', toolSuccess: false },
      { role: 'user', content: '[Subagent report]\nAgent: explorer (child-123)\nStatus: completed\nFinding' },
      { role: 'assistant', content: 'z'.repeat(2000) },
      { role: 'user', content: 'recent follow-up' },
    ]

    const summary = compactMessages(messages, 20).messages.find(message => message.content.includes('Compacted'))

    expect(summary?.content).toContain(hash)
    expect(summary?.content).toContain('str_replace src/failed.ts: failed')
    expect(summary?.content).toContain('child-123')
  })

  it('keeps complete native provider units and their tool results together', () => {
    const state = {
      version: 1 as const, provider: 'anthropic', endpoint: 'https://anthropic.example/v1/messages', model: 'test-model',
      data: [{ type: 'thinking', thinking: 'opaque', signature: 'signature==' }],
      text: '', toolCalls: [{ id: 'native-call', name: 'read_file', arguments: { path: 'a.ts' } }],
    }
    const messages: ModelMessage[] = [
      system,
      { role: 'user', content: 'goal' },
      { role: 'assistant', content: '', toolCalls: state.toolCalls, providerState: state },
      { role: 'tool', toolCallId: 'native-call', toolName: 'read_file', content: 'contents' },
      { role: 'assistant', content: 'x'.repeat(600) },
      { role: 'user', content: 'next' },
    ]

    const result = compactMessages(messages, 300)

    expect(result.messages).toContainEqual(messages[2])
    expect(result.messages).toContainEqual(messages[3])
    assertToolPairsIntact(result.messages)
  })

  it('returns a context limit when pinned summary evidence exceeds its allocation', () => {
    const messages: ModelMessage[] = [
      system,
      { role: 'user', content: 'goal' },
      { role: 'assistant', content: 'Decision: preserve the verified evidence\n' + 'x'.repeat(2000) },
      { role: 'user', content: 'recent follow-up' },
    ]

    expect(() => compactMessages(messages, 20, { maxSummaryTokens: 5, maxHistoryTokens: 1000 }))
      .toThrow(expect.objectContaining({ code: 'context_exceeded' }))
  })

  it('returns an explicit context limit instead of exceeding a small available budget', () => {
    const messages: ModelMessage[] = [system, { role: 'user', content: 'x'.repeat(2000) }]

    expect(() => compactMessages(messages, 8000, { maxHistoryTokens: 50 }))
      .toThrow(expect.objectContaining({ code: 'context_exceeded' }))
  })

  it('keeps a pending tool call verbatim even when it is older than the budget', () => {
    const messages: ModelMessage[] = [
      system,
      { role: 'user', content: 'goal' },
      { role: 'assistant', content: 'b'.repeat(2000) },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c9', name: 'run_command', arguments: { cmd: 'npm test' } }] },
    ]

    const result = compactMessages(messages, 10)

    expect(result.messages).toContainEqual(messages[3])
  })
})
