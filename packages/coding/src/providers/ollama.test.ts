import { describe, it, expect, vi, beforeEach } from 'vitest'
import { OllamaAdapter } from './ollama.js'
import { ProviderError, type ModelEvent, type ModelRequest } from '../contracts/model.js'

const chatMock = vi.fn()

vi.mock('ollama', () => ({
  Ollama: class {
    chat = (...args: unknown[]) => chatMock(...args)
  },
}))

type Chunk = {
  message: { role: string; content: string; tool_calls?: unknown[] }
  done?: boolean
  prompt_eval_count?: number
  eval_count?: number
}

function streamOf(chunks: Chunk[], abort = vi.fn()) {
  const iterator = (async function* () {
    for (const chunk of chunks) yield chunk
  })() as AsyncGenerator<Chunk> & { abort: () => void }
  iterator.abort = abort
  return iterator
}

function request(overrides: Partial<ModelRequest> = {}): ModelRequest {
  return {
    model: 'fake-model',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
    ...overrides,
  }
}

async function collect(events: AsyncIterable<ModelEvent>): Promise<ModelEvent[]> {
  const out: ModelEvent[] = []
  for await (const event of events) out.push(event)
  return out
}

describe('OllamaAdapter', () => {
  let adapter: OllamaAdapter

  beforeEach(() => {
    chatMock.mockReset()
    adapter = new OllamaAdapter({ host: 'http://localhost:11434' })
  })

  it('normalizes_text_and_usage_then_ends', async () => {
    chatMock.mockResolvedValueOnce(streamOf([
      { message: { role: 'assistant', content: 'Xin ' } },
      { message: { role: 'assistant', content: 'chào' } },
      { message: { role: 'assistant', content: '' }, done: true, prompt_eval_count: 10, eval_count: 5 },
    ]))

    const events = await collect(adapter.stream(request(), new AbortController().signal))

    expect(events).toEqual([
      { type: 'text-delta', text: 'Xin ' },
      { type: 'text-delta', text: 'chào' },
      { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } },
      { type: 'end' },
    ])
  })

  it('normalizes_tool_calls_with_distinct_ids_for_same_name', async () => {
    chatMock.mockResolvedValueOnce(streamOf([
      {
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [
            { function: { name: 'read_file', arguments: { path: 'a.ts' } } },
            { function: { name: 'read_file', arguments: { path: 'b.ts' } } },
          ],
        },
      },
      { message: { role: 'assistant', content: '' }, done: true },
    ]))

    const events = await collect(adapter.stream(request(), new AbortController().signal))
    const calls = events.filter(e => e.type === 'tool-call-delta')

    expect(calls).toHaveLength(2)
    expect(calls[0]).toMatchObject({ name: 'read_file' })
    expect(calls[1]).toMatchObject({ name: 'read_file' })
    expect((calls[0] as { id: string }).id).not.toBe((calls[1] as { id: string }).id)
    expect(JSON.parse((calls[0] as { argumentsDelta: string }).argumentsDelta)).toEqual({ path: 'a.ts' })
    expect(JSON.parse((calls[1] as { argumentsDelta: string }).argumentsDelta)).toEqual({ path: 'b.ts' })
  })

  it('skips_duplicate_tool_calls_within_one_response', async () => {
    const call = { function: { name: 'list_dir', arguments: { path: '.' } } }
    chatMock.mockResolvedValueOnce(streamOf([
      { message: { role: 'assistant', content: '', tool_calls: [call, call] } },
      { message: { role: 'assistant', content: '' }, done: true },
    ]))

    const events = await collect(adapter.stream(request(), new AbortController().signal))

    expect(events.filter(e => e.type === 'tool-call-delta')).toHaveLength(1)
  })

  it('maps_request_messages_tools_and_tool_results', async () => {
    chatMock.mockResolvedValueOnce(streamOf([{ message: { role: 'assistant', content: '' }, done: true }]))

    await collect(adapter.stream(request({
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'list_dir', arguments: { path: '.' } }] },
        { role: 'tool', content: 'files', toolCallId: 'c1', toolName: 'list_dir' },
      ],
      tools: [{ name: 'list_dir', description: 'List', inputSchema: { type: 'object', properties: {}, required: [] } }],
      temperature: 0.2,
      contextWindow: 8192,
    }), new AbortController().signal))

    const sent = chatMock.mock.calls[0][0]
    expect(sent.model).toBe('fake-model')
    expect(sent.stream).toBe(true)
    expect(sent.options).toEqual({ temperature: 0.2, num_ctx: 8192 })
    expect(sent.messages[1].tool_calls).toEqual([{ function: { name: 'list_dir', arguments: { path: '.' } } }])
    expect(sent.messages[2]).toMatchObject({ role: 'tool', content: 'files', tool_name: 'list_dir' })
    expect(sent.tools).toEqual([{
      type: 'function',
      function: {
        name: 'list_dir',
        description: 'List',
        parameters: { type: 'object', properties: {}, required: [] },
      },
    }])
  })

  it.each([
    [401, 'auth', false],
    [403, 'auth', false],
    [404, 'model_not_found', false],
    [429, 'rate_limit', true],
    [503, 'server', true],
  ])('normalizes_http_status_%i', async (status, code, retryable) => {
    chatMock.mockRejectedValueOnce(Object.assign(new Error('boom'), { status_code: status }))

    const error = await collect(adapter.stream(request(), new AbortController().signal)).catch(e => e)

    expect(error).toBeInstanceOf(ProviderError)
    expect(error).toMatchObject({ code, retryable })
  })

  it('normalizes_connection_refused_as_unavailable', async () => {
    chatMock.mockRejectedValueOnce(new TypeError('fetch failed'))

    const error = await collect(adapter.stream(request(), new AbortController().signal)).catch(e => e)

    expect(error).toMatchObject({ code: 'unavailable', retryable: true })
  })

  it('normalizes_stream_without_done_as_invalid_stream', async () => {
    const broken = (async function* () {
      yield { message: { role: 'assistant', content: 'dở' } }
      throw new Error('Did not receive done or success response in stream.')
    })() as AsyncGenerator<Chunk> & { abort: () => void }
    broken.abort = vi.fn()
    chatMock.mockResolvedValueOnce(broken)

    const error = await collect(adapter.stream(request(), new AbortController().signal)).catch(e => e)

    expect(error).toMatchObject({ code: 'invalid_stream', retryable: false })
  })

  it('aborts_the_ollama_stream_when_signal_fires', async () => {
    const abort = vi.fn()
    chatMock.mockResolvedValueOnce(streamOf([{ message: { role: 'assistant', content: 'x' } }], abort))
    const controller = new AbortController()

    const iterator = adapter.stream(request(), controller.signal)[Symbol.asyncIterator]()
    await iterator.next()
    controller.abort()

    expect(abort).toHaveBeenCalledTimes(1)
  })

  it('sends the request output cap as num_predict', async () => {
    chatMock.mockResolvedValueOnce(streamOf([{ message: { role: 'assistant', content: 'ok' }, done: true }]))
    await collect(adapter.stream(request({ maxOutputTokens: 4096 }), new AbortController().signal))
    expect(chatMock.mock.calls.at(-1)![0].options.num_predict).toBe(4096)
  })
})
