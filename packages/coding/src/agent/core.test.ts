import { lifecycleControlEvents } from '../test-utils/lifecycle.test-support.js'
import { describe, it, expect, vi } from 'vitest'
import { readFile } from 'fs/promises'
import { existsSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Agent } from './core.js'
import type { ModelEvent, ModelRequest, ProviderAdapter } from '../contracts/model.js'
import type { AgentEvent } from './events.js'
import { validateHistory, providerState } from '../providers/provider-state.js'
import { estimateTokens } from '../prompts/composer.js'
import { settings } from '../config/settings.js'
import { ContextEngine } from '../context/engine.js'

class FakeProvider implements ProviderAdapter {
  readonly requests: ModelRequest[] = []

  constructor(private readonly turn: (index: number) => ModelEvent[]) {}

  get calls(): number {
    return this.requests.length
  }

  async *stream(request: ModelRequest, _signal: AbortSignal): AsyncIterable<ModelEvent> {
    const control = lifecycleControlEvents(request); if (control) { yield* control; return }

    this.requests.push(structuredClone(request))
    for (const event of this.turn(this.requests.length - 1)) yield event
  }
}

function text(content: string): ModelEvent[] {
  return [{ type: 'text-delta', text: content }, { type: 'end' }]
}

function toolCall(id: string, name: string, args: Record<string, unknown>): ModelEvent[] {
  return [
    { type: 'tool-call-delta', id, name, argumentsDelta: JSON.stringify(args) },
    { type: 'end' },
  ]
}

function scripted(...turns: ModelEvent[][]): FakeProvider {
  return new FakeProvider(index => turns[index] ?? text('(hết kịch bản)'))
}

describe('Agent loop', () => {
  it('announces silent delegation before the spawn tool executes', async () => {
    const events: AgentEvent[] = []
    const provider = scripted(toolCall('spawn-one', 'spawn_agent', { type: 'explorer', task: 'find source' }), text('reviewed'))
    const agent = new Agent(provider, { model: 'fake', onEvent: e => events.push(e), approveToolCall: async () => true })
    agent.registerTool({ name: 'spawn_agent', description: 'spawn', inputSchema: { type: 'object' }, effect: 'execute', async execute() {
      expect(events.some(e => e.type === 'progress' && e.message.includes('explorer'))).toBe(true)
      return { ok: true, output: 'child-one' }
    } })
    const result = await agent.chat('delegate')
    expect(result.content).toBe('reviewed')
    const progress = events.findIndex(e => e.type === 'progress')
    expect(progress).toBeGreaterThanOrEqual(0)
    expect(progress).toBeLessThan(events.findIndex(e => e.type === 'tool-call'))
  })

  it('counts_one_iteration_per_model_request', async () => {
    const provider = scripted(text('Xin chào'))

    const agent = new Agent(provider, { model: 'fake' })
    const result = await agent.chat('hi')

    expect(provider.calls).toBe(1)
    // A greeting skips preparation: execution is the only request.
    expect(result.iterations).toBe(1)
    expect(result.content).toBe('Xin chào')
  })

  it('has_no_fixed_tool_call_limit_and_runs_until_the_model_answers', async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'core-many-tools-'))
    try {
      const rounds = 25
      const provider = new FakeProvider(index =>
        index < rounds ? toolCall(`c${index}`, 'list_dir', { path: '.' }) : text('Kết luận'),
      )
      const events: AgentEvent[] = []

      const agent = new Agent(provider, { model: 'fake', workspaceRoot, limits: { maxRepeatedToolSignature: 30 }, approveToolCall: async () => true, onEvent: e => events.push(e) })
      const result = await agent.chat('khảo sát')

      expect(provider.calls).toBe(rounds + 1)
      expect(result.iterations).toBe(rounds + 3)
      expect(result.toolCallCount).toBe(rounds)
      expect(result.content).toBe('Kết luận')
      expect(provider.requests.every(request => request.tools.length > 0)).toBe(true)
      const streamed = events
        .filter((e): e is Extract<AgentEvent, { type: 'text-delta' }> => e.type === 'text-delta')
        .map(e => e.text)
        .join('')
      expect(streamed).not.toContain('giới hạn')
    } finally { rmSync(workspaceRoot, { recursive: true, force: true }) }
  })

  it('stops_when_the_run_is_aborted_and_does_not_call_the_provider_again', async () => {
    const controller = new AbortController()
    const provider = new FakeProvider(index => {
      if (index === 2) controller.abort()
      return toolCall('c', 'list_dir', { path: '.' })
    })

    const agent = new Agent(provider, { model: 'fake' })

    expect(await agent.chat('loop until cancelled', controller.signal)).toMatchObject({stopReason: 'aborted', finalState: 'stopped'})
    expect(provider.calls).toBe(3)
  })

  it('publishes the stopped loop phase before loop-stopped when a run is aborted', async () => {
    const controller = new AbortController()
    const provider = new FakeProvider(index => {
      if (index === 1) controller.abort()
      return toolCall('c', 'list_dir', { path: '.' })
    })
    const events: AgentEvent[] = []
    const agent = new Agent(provider, { model: 'fake', onEvent: event => events.push(event) })

    await agent.chat('loop until cancelled', controller.signal)
    const tail = events.filter(event => event.type === 'loop-phase' || event.type === 'loop-stopped').slice(-2)
    expect(tail[0]).toMatchObject({ type: 'loop-phase', phase: 'stopped' })
    expect(tail[1]).toMatchObject({ type: 'loop-stopped', reason: 'aborted' })
  })

  it('returns_text_without_running_example_json', async () => {
    const reply = [
      'Bạn có thể gọi tool như ví dụ bên dưới:',
      '```json',
      '{"name": "read_file", "arguments": {"path": "src/index.ts"}}',
      '```',
      'Bạn muốn tôi làm gì tiếp?',
    ].join('\n')
    const provider = scripted(text(reply))
    const approveToolCall = vi.fn(async () => true)

    const agent = new Agent(provider, { model: 'fake', approveToolCall })
    const result = await agent.chat('how do I read a file?')

    expect(approveToolCall).not.toHaveBeenCalled()
    expect(result.toolCallCount).toBe(0)
    expect(result.iterations).toBe(2)
    expect(result.content).toBe(reply)
  })

  it('runs_text_tool_call_when_the_whole_reply_is_the_call', async () => {
    const provider = scripted(
      text('```json\n{"name": "list_dir", "arguments": {"path": "."}}\n```'),
      text('Xong'),
    )
    const calls: string[] = []
    const approveToolCall = async (call: { name: string }) => {
      calls.push(call.name)
      return false
    }

    const agent = new Agent(provider, { model: 'fake', approveToolCall })
    const result = await agent.chat('list files')

    expect(calls).toEqual([])
    expect(result.iterations).toBe(4)
    expect(result.toolCallCount).toBe(1)
  })

  it('asks before a write tool and does not write when the user refuses', async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'core-ws-'))
    try {
      const provider = scripted(
        toolCall('w1', 'write_file', { path: 'created.ts', content: 'export {}' }),
        text('stop'),
      )
      const asked: string[] = []
      const agent = new Agent(provider, {
        model: 'fake',
        workspaceRoot,
        approveToolCall: async call => {
          asked.push(call.name)
          return false
        },
      })
      const result = await agent.chat('create a file')

      expect(asked).toEqual(['write_file'])
      expect(existsSync(join(workspaceRoot, 'created.ts'))).toBe(false)
      expect(result.toolCallCount).toBe(1)
      expect(provider.requests[1].messages.find(m => m.role === 'tool')).toMatchObject({
        content: expect.stringContaining('approval_denied'),
      })
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true })
    }
  })
})

describe('Agent contracts', () => {
  it('runs_text_tool_text_round_trip_through_provider_adapter', async () => {
    const provider = scripted(
      toolCall('call-1', 'list_dir', { path: '.' }),
      text('Đã liệt kê xong'),
    )
    const events: AgentEvent[] = []

    const agent = new Agent(provider, {
      model: 'fake',
      approveToolCall: async () => true,
      onEvent: event => events.push(event),
    })
    const result = await agent.chat('list files')

    expect(result.content).toBe('Đã liệt kê xong')
    expect(result.iterations).toBe(4)
    expect(result.toolCallCount).toBe(1)
    expect(events.filter(e => e.type !== 'loop-phase').map(e => e.type)).toEqual(['progress', 'tool-call', 'tool-result', 'text-delta'])
  })

  it('keeps_tool_result_linked_to_tool_call_id', async () => {
    const provider = scripted(
      toolCall('call-42', 'list_dir', { path: '.' }),
      text('ok'),
    )
    const events: AgentEvent[] = []

    const agent = new Agent(provider, {
      model: 'fake',
      approveToolCall: async () => true,
      onEvent: event => events.push(event),
    })
    await agent.chat('list')

    const toolCallEvent = events.find(e => e.type === 'tool-call')
    const toolResultEvent = events.find(e => e.type === 'tool-result')
    expect(toolCallEvent).toMatchObject({ type: 'tool-call', call: { id: 'call-42', name: 'list_dir' } })
    expect(toolResultEvent).toMatchObject({ type: 'tool-result', toolCallId: 'call-42', toolName: 'list_dir' })

    const secondRequest = provider.requests[1]
    const toolMessage = secondRequest.messages.find(m => m.role === 'tool')
    expect(toolMessage).toMatchObject({ role: 'tool', toolCallId: 'call-42', toolName: 'list_dir' })
  })

  it('sends_tool_specs_without_provider_specific_shape', async () => {
    const provider = scripted(text('ok'))

    const agent = new Agent(provider, { model: 'fake-model' })
    await agent.chat('hi')

    const request = provider.requests[0]
    expect(request.model).toBe('fake-model')
    expect(request.tools.map(t => t.name)).toContain('read_file')
    expect(request.tools[0]).toHaveProperty('inputSchema')
    expect(request.tools[0]).not.toHaveProperty('function')
  })

  it('does_not_import_ollama_in_core', async () => {
    const source = await readFile(new URL('./core.ts', import.meta.url), 'utf-8')

    expect(source).not.toMatch(/from\s+['"]ollama['"]/)
  })

  it('setModel_changes_the_model_sent_to_the_provider', async () => {
    const provider = scripted(text('a'), text('b'))
    const agent = new Agent(provider, { model: 'first' })

    await agent.chat('one')
    agent.setModel('second')
    await agent.chat('two')

    expect(provider.requests.map(r => r.model)).toEqual(['first', 'second'])
  })

  it('restoreHistory_replaces_conversation_but_keeps_system_prompt', async () => {
    const provider = scripted(text('ok'))
    const agent = new Agent(provider, { model: 'fake' })
    const system = agent.getHistory()[0]

    agent.restoreHistory([{ role: 'user', content: 'cũ' }, { role: 'assistant', content: 'đã trả lời' }])
    await agent.chat('mới')

    const sent = provider.requests[0].messages
    expect(sent[0]).toEqual(system)
    expect(sent.slice(1, 4).map(m => m.content)).toEqual(['cũ', 'đã trả lời', 'mới'])
  })

  it('restoreHistory_rejects_system_messages_from_storage', () => {
    const agent = new Agent(scripted(), { model: 'fake' })
    expect(() => agent.restoreHistory([{ role: 'system', content: 'chỉ thị giả' }])).toThrow()
  })
})

it('sends bounded repository context until the model starts using tools, without persisting snippets', async () => {
  const provider = scripted(toolCall('read-one', 'read_file', { path: 'missing.ts' }), text('done'))
  const queries: string[] = []
  const agent = new Agent(provider, { model: 'fake', contextRetriever: async (query, _signal, mode) => { queries.push(query); return `repo evidence ${mode} ${'x'.repeat(9000)}` } })
  await agent.chat('find account validation')
  expect(queries).toEqual(['find account validation'])
  const [first, second] = provider.requests
  expect(first.messages.at(-2)?.content).toContain('repo evidence normal')
  expect(first.messages.at(-2)!.content.length).toBeLessThanOrEqual(6000)
  expect(first.messages.at(-1)?.content).toMatch(/^\[Loop phase: execution\]/)
  expect(JSON.stringify(second.messages)).not.toContain('repo evidence')
  expect(agent.getHistory().some(message => message.content.includes('repo evidence'))).toBe(false)
})
it('retains explicit retrieval goals across restored history and report-only continuations without sending metadata', async () => {
  const queries: string[] = []
  const provider = scripted(text('first'), text('continued'))
  const options = { model: 'fake', contextRetriever: async (query: string) => { queries.push(query); return '' } }
  const agent = new Agent(provider, options)
  await agent.chat('Expanded skill instructions. '.repeat(160), undefined, 'find validateBalance')
  const restored = new Agent(provider, options)
  restored.restoreHistory(agent.getHistory().filter(message => message.role !== 'system'))
  await restored.chat('Background child report. '.repeat(160), undefined, '')
  expect(queries).toEqual(['find validateBalance', 'find validateBalance'])
  expect(provider.requests.flatMap(request => request.messages).some(message => 'retrievalQuery' in message)).toBe(false)
  expect(restored.getHistory().find(message => message.role === 'user')).toMatchObject({ retrievalQuery: 'find validateBalance' })
})
it('continues when retrieval fails or ignores cancellation, and passes plan mode to the retriever', async () => {
  const provider = scripted(text('first'), text('second'))
  let calls = 0
  const agent = new Agent(provider, { model: 'fake', mode: 'plan', contextRetriever: async (_query, _signal, mode) => {
    expect(mode).toBe('plan'); calls++
    if (calls === 1) throw new Error('model offline')
    return new Promise<string>(() => {})
  } })
  await agent.chat('find source')
  await agent.chat('continue')
  expect(provider.requests).toHaveLength(2)
  expect(calls).toBe(2)
  expect(agent.getHistory().filter(m => m.role === 'assistant' && !m.internal).at(-1)?.content).toBe('second')
}, 10000)

it('bounds long requests while preserving the current goal, native tool pairs and the latest evidence', async () => {
  const provider = scripted(text('done'))
  const agent = new Agent(provider, { model: 'fake', contextWindow: 8192, contextRetriever: async () => 'repo evidence' })
  const messages: import('../contracts/model.js').ModelMessage[] = [{ role: 'user', content: 'Old task' }]
  for (let i = 0; i < 20; i++) {
    const call = { id: `old-${i}`, name: 'read_file', arguments: { path: `${i}.ts` } }
    messages.push({ role: 'assistant', content: '', toolCalls: [call] },
      { role: 'tool', toolCallId: call.id, toolName: call.name, content: `old file ${i}\n${'x'.repeat(5000)}`, toolSuccess: true })
  }
  messages.push({ role: 'user', content: 'Implement the LSP plan; preserve dirty changes.' })
  const call = { id: 'latest', name: 'read_file', arguments: { path: 'pool.ts' } }
  const native = { role: 'assistant' as const, content: '', toolCalls: [call],
    providerState: providerState('anthropic', 'https://example.test/messages', 'fake', [{ type: 'tool_use', id: 'latest', name: 'read_file', input: call.arguments }], '', [call]) }
  messages.push(native, { role: 'tool', toolCallId: 'latest', toolName: 'read_file', content: 'pool.ts latest evidence' })
  agent.restoreHistory(messages)
  await agent.chat('Child report: findings available', undefined, '')
  const request = provider.requests[0]
  expect(estimateTokens(JSON.stringify(request.messages)) + estimateTokens(JSON.stringify(request.tools))).toBeLessThanOrEqual(7168)
  expect(request.messages).toContainEqual({ role: 'user', content: 'Implement the LSP plan; preserve dirty changes.' })
  expect(request.messages).toContainEqual(native)
  expect(request.messages.some(message => message.content === 'pool.ts latest evidence')).toBe(true)
  expect(request.messages.at(-2)?.content).toContain('repo evidence')
  expect(() => validateHistory(request, 'anthropic', 'https://example.test/messages')).not.toThrow()
  // In-task compaction rewrites the saved history once; what the next step needs stays verbatim.
  const saved = agent.getHistory()
  expect(saved).toContainEqual(native)
  expect(saved.some(message => message.content === 'pool.ts latest evidence')).toBe(true)
  expect(saved.some(message => /^\[(Output removed at compaction|Context compacted by the runtime)/.test(message.content))).toBe(true)
})

it('compacts an oversized tool output from an earlier turn instead of resending it', async () => {
  const provider = scripted(text('done'))
  const agent = new Agent(provider, { model: 'fake', contextWindow: 8192 })
  const content = `=== file.ts (sha256 abc) ===\n${'x'.repeat(90000)}\nTAIL: test failed`
  agent.restoreHistory([{ role: 'user', content: 'Fix tests' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'large', name: 'read_file', arguments: { path: 'file.ts' } }] },
    { role: 'tool', toolName: 'read_file', toolCallId: 'large', content }])
  await agent.chat('continue')
  const sent = provider.requests.flatMap(request => request.messages).find(message => message.role === 'tool')!
  expect(sent.content).toContain('read_file file.ts')
  expect(sent.content.length).toBeLessThan(20000)
  // Clipping of an output still in the recent window is covered in request-context.test.ts.
  expect(agent.getHistory().find(message => message.role === 'tool')!.content).not.toBe(content)
})

it('does not silently trim an oversized user instruction to fit the context', async () => {
  const provider = scripted(text('should not be called'))
  const agent = new Agent(provider, { model: 'fake', contextWindow: 8192 })
  await expect(agent.chat('instruction '.repeat(10000))).rejects.toMatchObject({ code: 'context_exceeded', retryable: false })
  expect(provider.requests).toHaveLength(0)
})

it('uses the configured context size for both request budgeting and provider input', async () => {
  const provider = scripted(text('done'))
  const agent = new Agent(provider, { model: 'fake', contextWindow: 32768 })
  await agent.chat('x'.repeat(50000))
  expect(provider.requests[0].contextWindow).toBe(32768)
  expect(provider.requests[0].messages.find(message => message.role === 'user')?.content).toHaveLength(50000)
})

it('uses the JSON runtime context setting and ignores the old environment override', async () => {
  const previous = settings.agent.contextWindow
  vi.stubEnv('CODING_AGENT_CONTEXT_WINDOW', '1024')
  settings.agent.contextWindow = 32768
  try {
    const provider = scripted(text('done'))
    await new Agent(provider, { model: 'fake' }).chat('x'.repeat(50000))
    expect(provider.requests[0].contextWindow).toBe(32768)
  } finally { settings.agent.contextWindow = previous; vi.unstubAllEnvs() }
})

describe('Agent characterization', () => {
  it('chat returns the final response', async () => {
    const provider = scripted(text('final answer'))
    const agent = new Agent(provider, { model: 'fake' })
    const result = await agent.chat('hello')
    expect(result.content).toBe('final answer')
    expect(result.finalState).toBe('done')
  })

  it('preserves tool-call and tool-result order in a multi-tool turn', async () => {
    const provider = new FakeProvider(index => index === 0
      ? [
          { type: 'tool-call-delta', id: 'first', name: 'list_dir', argumentsDelta: JSON.stringify({ path: '.' }) },
          { type: 'tool-call-delta', id: 'second', name: 'list_dir', argumentsDelta: JSON.stringify({ path: '.' }) },
          { type: 'end' },
        ]
      : text('done'))
    const agent = new Agent(provider, { model: 'fake', approveToolCall: async () => true })
    const result = await agent.chat('inspect')
    expect(result.content).toBe('done')
    const toolMessages = agent.getHistory().filter(message => message.role === 'tool')
    expect(toolMessages.map(message => message.toolCallId)).toEqual(['first', 'second'])
  })
})

describe('Agent continuation characterization', () => {
  it('continueWithReports rejects an empty report', async () => {
    const provider = scripted(text('done'))
    const agent = new Agent(provider, { model: 'fake' })
    await expect(agent.continueWithReports('', new AbortController().signal)).rejects.toThrow('Report continuation requires new evidence')
  })
})

describe('Agent restoreHistory characterization', () => {
  it('rebuilds only observed successful operations and preserves mismatch consumption', async () => {
    const root = mkdtempSync(join(tmpdir(), 'restore-history-'))
    const contextEngine = new ContextEngine(root)
    const readHash = 'a'.repeat(64)
    const editedHash = 'b'.repeat(64)
    const messages: import('../contracts/model.js').ModelMessage[] = [
      { role: 'assistant', content: '', toolCalls: [{ id: 'read-ok', name: 'read_file', arguments: { path: 'read.txt' } }] },
      { role: 'tool', toolCallId: 'read-ok', toolName: 'read_file', content: `=== read.txt (dòng 1-1 / 1, sha256 ${readHash}) ===\ncontent`, toolSuccess: true },
      { role: 'assistant', content: '', toolCalls: [{ id: 'mut-interrupted', name: 'write_file', arguments: { path: 'interrupted.txt' } }] },
      { role: 'tool', toolCallId: 'mut-interrupted', toolName: 'write_file', content: 'failed', toolSuccess: false, toolCompletionUnknown: true },
      { role: 'assistant', content: '', toolCalls: [{ id: 'mut-skipped', name: 'write_file', arguments: { path: 'skipped.txt' } }] },
      { role: 'tool', toolCallId: 'mut-skipped', toolName: 'write_file', content: 'denied', toolSuccess: false },
      { role: 'assistant', content: '', toolCalls: [{ id: 'pending', name: 'read_file', arguments: { path: 'pending.txt' } }] },
      { role: 'tool', toolCallId: 'orphan', toolName: 'read_file', content: `=== orphan.txt (dòng 1-1 / 1, sha256 ${readHash}) ===\ncontent`, toolSuccess: true },
      { role: 'assistant', content: '', toolCalls: [{ id: 'mismatch', name: 'read_file', arguments: { path: 'mismatch.txt' } }] },
      { role: 'tool', toolCallId: 'mismatch', toolName: 'write_file', content: 'wrong name', toolSuccess: true },
      { role: 'tool', toolCallId: 'mismatch', toolName: 'read_file', content: `=== later.txt (dòng 1-1 / 1, sha256 ${readHash}) ===\ncontent`, toolSuccess: true },
      { role: 'user', content: `WorkingSummary v2: ${JSON.stringify({ version: 2, goal: 'g', decisions: [], files: [{ path: 'summary-read.txt', hash: editedHash, edited: false }, { path: 'summary-edited.txt', edited: true }], tests: [], unresolved: [], childReports: [] })}` },
    ]
    const provider = scripted(text('done'))
    const agent = new Agent(provider, { model: 'fake', contextEngine })
    agent.restoreHistory(messages)
    const reads = contextEngine.readRecords().map(record => record.path)
    const stale = contextEngine.staleFiles()
    expect(reads).toContain('read.txt')
    expect(reads).toContain('summary-read.txt')
    expect(reads).not.toContain('mismatch.txt')
    expect(reads).not.toContain('later.txt')
    expect(reads).not.toContain('pending.txt')
    expect(stale).toContain('interrupted.txt')
    expect(stale).toContain('summary-edited.txt')
    expect(stale).not.toContain('skipped.txt')
    rmSync(root, { recursive: true, force: true })
  })
})

describe('Agent stop and continuation characterization', () => {
  it('reports an aborted turn as stopped without another provider request', async () => {
    const controller = new AbortController()
    controller.abort()
    const provider = scripted(text('unused'))
    const agent = new Agent(provider, { model: 'fake' })
    const result = await agent.chat('wait', controller.signal)
    expect(result).toMatchObject({ stopReason: 'aborted', finalState: 'stopped' })
    expect(provider.calls).toBe(0)
  })

  it('resumes a repeated-tool stop only for a nonempty report', async () => {
    const provider = new FakeProvider(index => index < 2
      ? [{ type: 'tool-call-delta', id: `c${index}`, name: 'list_dir', argumentsDelta: JSON.stringify({ path: '.' }) }, { type: 'end' }]
      : text('resumed'))
    const agent = new Agent(provider, { model: 'fake', limits: { maxRepeatedToolSignature: 2 }, approveToolCall: async () => true })
    const stopped = await agent.chat('repeat')
    expect(stopped).toMatchObject({ stopReason: 'repeated_tool_call', finalState: 'stopped' })
    expect(provider.calls).toBe(2)
    const continued = await agent.continueWithReports('new evidence', new AbortController().signal)
    expect(continued.content).toBe('resumed')
    expect(provider.calls).toBe(3)
  })

  it('does not resume a non-repeated hard stop for a nonempty report', async () => {
    const controller = new AbortController()
    controller.abort()
    const provider = scripted(text('unused'))
    const agent = new Agent(provider, { model: 'fake' })
    const stopped = await agent.chat('wait', controller.signal)
    expect(stopped).toMatchObject({ stopReason: 'aborted', finalState: 'stopped' })
    const callsBefore = provider.calls
    const continued = await agent.continueWithReports('report', new AbortController().signal)
    expect(continued).toMatchObject({ stopReason: 'aborted', finalState: 'stopped' })
    expect(provider.calls).toBe(callsBefore)
  })
})

describe('Agent restored checkpoint characterization', () => {
  it('re-verifies a restored review candidate before completion', async () => {
    class FakeProvider implements ProviderAdapter {
      async *stream(request: ModelRequest): AsyncIterable<ModelEvent> {
        const control = lifecycleControlEvents(request); if (control) { yield* control; return }
        yield { type: 'text-delta', text: 'done' }
        yield { type: 'end' }
      }
    }
    const agent = new Agent(new FakeProvider(), { model: 'fake' })
    await agent.chat('hi')
    const snapshot = agent.getLoopSnapshot()
    expect(snapshot).toBeDefined()
    const reviewSnapshot = { ...snapshot!, stage: 'review' as const, state: { ...snapshot!.state, name: 'reviewing' as const, stopReason: undefined } }
    const restored = new Agent(new FakeProvider(), { model: 'fake' })
    restored.restoreHistory(agent.getHistory().slice(1))
    restored.restoreLoopSnapshot(reviewSnapshot)
    expect(restored.getLoopSnapshot()).toMatchObject({ stage: 'verify', state: { name: 'verifying' } })
  })

  it('restores finished turns unchanged', async () => {
    const agent = new Agent(new FakeProvider(() => text('done')), { model: 'fake' })
    await agent.chat('hi')
    const done = agent.getLoopSnapshot()!
    expect(done.state).toMatchObject({ name: 'done', stopReason: 'completed' })
    const stopped = { ...done, stage: 'verify' as const, candidate: undefined, state: { ...done.state, name: 'stopped' as const, stopReason: 'repeated_tool_call' as const } }
    for (const saved of [done, stopped]) {
      const restored = new Agent(new FakeProvider(() => text('unused')), { model: 'fake' })
      restored.restoreHistory(agent.getHistory().slice(1))
      restored.restoreLoopSnapshot(saved)
      expect(restored.getLoopSnapshot()).toMatchObject({ stage: saved.stage, state: { name: saved.state.name, stopReason: saved.state.stopReason } })
    }
  })
})

describe('Agent API guards', () => {
  it('refuses to reset or replace history while a turn is running', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const provider: ProviderAdapter = { async *stream(request) {
      const control = lifecycleControlEvents(request); if (control) { yield* control; return }
      await gate
      yield* text('done')
    } }
    const agent = new Agent(provider, { model: 'fake', initialTools: [] })
    const running = agent.chat('hello')
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(() => agent.reset()).toThrow()
    expect(() => agent.restoreHistory([])).toThrow()
    release()
    await running
    expect(() => agent.reset()).not.toThrow()
  })

  it('switches model without mutating the options object owned by the caller', async () => {
    const provider = new FakeProvider(() => text('ok'))
    const options = { model: 'first', initialTools: [] }
    const agent = new Agent(provider, options)
    agent.setModel('second')
    await agent.chat('hello')
    expect(options.model).toBe('first')
    expect(provider.requests.at(-1)?.model).toBe('second')
  })
})

describe('compatibility aliases', () => {
  it('does not offer alias tools to the model but still dispatches a call to one', async () => {
    const provider = scripted(toolCall('a1', 'spawn', {}), text('done'))
    const agent = new Agent(provider, { model: 'fake', initialTools: [], approveToolCall: async () => true })
    const ran: string[] = []
    const tool = { name: 'spawn_agent', description: 'spawn', inputSchema: { type: 'object' }, effect: 'read' as const,
      async execute() { ran.push('ok'); return { ok: true as const, output: 'spawned' } } }
    agent.registerTool(tool)
    agent.registerTool({ ...tool, name: 'spawn', hiddenAlias: true })
    await agent.chat('delegate')
    expect(provider.requests.every(r => !r.tools.some(t => t.name === 'spawn'))).toBe(true)
    expect(provider.requests[0].tools.map(t => t.name)).toContain('spawn_agent')
    expect(ran).toEqual(['ok'])
  })
})

describe('deferred tools', () => {
  const figma = { name: 'mcp__figma__get_data', description: 'Fetch a Figma file. Returns nodes and styles for the given key.', deferred: true,
    inputSchema: { type: 'object', properties: { fileKey: { type: 'string', description: 'x'.repeat(400) } }, required: ['fileKey'] }, effect: 'read' as const }

  it('offers only load_tool until the model loads a deferred tool, then offers its full schema', async () => {
    const provider = scripted(toolCall('l1', 'load_tool', { name: 'mcp__figma__get_data' }), toolCall('f1', 'mcp__figma__get_data', { fileKey: 'abc' }), text('done'))
    const agent = new Agent(provider, { model: 'fake', initialTools: [], approveToolCall: async () => true })
    const ran: unknown[] = []
    agent.registerTool({ ...figma, async execute(input) { ran.push(input); return { ok: true as const, output: 'nodes' } } })
    await agent.chat('read the figma file')

    const [first, second] = provider.requests
    expect(first.tools.map(t => t.name)).toEqual(['load_tool'])
    expect(first.tools[0].description).toContain('mcp__figma__get_data: Fetch a Figma file.')
    expect(JSON.stringify(first.tools)).not.toContain('x'.repeat(400))
    expect(second.tools.map(t => t.name)).toContain('mcp__figma__get_data')
    expect(second.messages.find(m => m.role === 'tool')?.content).toContain('"fileKey"')
    expect(ran).toEqual([{ fileKey: 'abc' }])
  })

  it('does not offer load_tool when nothing is deferred', async () => {
    const provider = scripted(text('done'))
    const agent = new Agent(provider, { model: 'fake', initialTools: [] })
    await agent.chat('hi')
    expect(provider.requests[0].tools.map(t => t.name)).not.toContain('load_tool')
  })

  it('reports an unknown name instead of loading it', async () => {
    const provider = scripted(toolCall('l1', 'load_tool', { name: 'nope' }), text('done'))
    const agent = new Agent(provider, { model: 'fake', initialTools: [], approveToolCall: async () => true })
    agent.registerTool({ ...figma, async execute() { return { ok: true as const, output: '' } } })
    await agent.chat('x')
    expect(provider.requests[1].messages.find(m => m.role === 'tool')).toMatchObject({ toolSuccess: false })
  })
})

it('accepts an inherited load_tool in initialTools and keeps its own', async () => {
  const parent = new Agent(scripted(text('x')), { model: 'fake', initialTools: [] })
  const inherited = (parent as unknown as { registry: { list(): import('../tools/registry.js').ToolDefinition[] } }).registry.list()
  expect(() => new Agent(scripted(text('x')), { model: 'fake', initialTools: inherited })).not.toThrow()
})

it('sends no placeholder hint when retrieval fails, so weak models do not read it as tools being unavailable', async () => {
  const provider = scripted(text('done'))
  const agent = new Agent(provider, { model: 'fake', contextRetriever: async () => { throw new Error('index building') },
    diagnosticHint: async () => { throw new Error('lsp down') } })
  await agent.chat('find source')
  expect(JSON.stringify(provider.requests[0].messages.slice(1))).not.toMatch(/unavailable/i)
})
