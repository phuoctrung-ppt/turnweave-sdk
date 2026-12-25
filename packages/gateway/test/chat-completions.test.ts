import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { inspect } from 'node:util'
import { ChatCompletionsAdapter } from '../src/providers/chat-completions.ts'
import { ProviderError, type ModelEvent, type ModelRequest } from '../src/contracts/model.ts'
import { ConfigError } from '../src/config/schema.ts'

const fetchMock = vi.fn<typeof fetch>()
const endpoint = 'https://gateway.example/custom/infer?version=2'
const request: ModelRequest = {
  model: 'vendor/exact-model:revision',
  messages: [{ role: 'user', content: 'hi' }],
  tools: [],
}
const signal = () => new AbortController().signal
const delta = (value: unknown, finish_reason: string | null = null) => ({
  choices: [{ index: 0, delta: value, finish_reason }],
})
const frame = (value: unknown) => `data: ${JSON.stringify(value)}\r\n\r\n`
const finish = frame(delta({}, 'stop')) + 'data: [DONE]\r\n\r\n'

// Real byte stream, fragmented independently of SSE frames and UTF-8 characters.
function response(text: string, fragmentSize = 7): Response {
  const bytes = new TextEncoder().encode(text)
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < bytes.length; i += fragmentSize) controller.enqueue(bytes.slice(i, i + fragmentSize))
        controller.close()
      },
    }),
    { headers: { 'content-type': 'text/event-stream' } },
  )
}

async function collect(events: AsyncIterable<ModelEvent>): Promise<ModelEvent[]> {
  const out: ModelEvent[] = []
  for await (const event of events) out.push(event)
  return out
}

describe('ChatCompletionsAdapter', () => {
  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
  })
  afterEach(() => vi.unstubAllGlobals())

  it('preserves fragmented tool arguments and distinguishes same-name calls by ID', async () => {
    fetchMock.mockResolvedValue(
      response(
        [
          frame(
            delta({
              tool_calls: [
                { index: 0, id: 'call-a', type: 'function', function: { name: 'read_file', arguments: '{"pa' } },
                { index: 1, id: 'call-b', type: 'function', function: { name: 'read_file', arguments: '{"path":' } },
              ],
            }),
          ),
          frame(
            delta({
              tool_calls: [
                { index: 1, function: { arguments: '"b.ts"}' } },
                { index: 0, function: { arguments: 'th":"a.ts"}' } },
              ],
            }),
          ),
          frame(delta({}, 'tool_calls')),
          'data: [DONE]\n\n',
        ].join(''),
      ),
    )
    const events = await collect(new ChatCompletionsAdapter({ endpoint }).stream(request, signal()))
    const calls = events.filter(e => e.type === 'tool-call-delta')
    expect(calls.map(c => c.id)).toEqual(['call-a', 'call-b', 'call-b', 'call-a'])
    expect(calls.filter(c => c.name).map(c => c.name)).toEqual(['read_file', 'read_file'])
    expect(
      JSON.parse(
        calls
          .filter(c => c.id === 'call-a')
          .map(c => c.argumentsDelta ?? '')
          .join(''),
      ),
    ).toEqual({ path: 'a.ts' })
    expect(
      JSON.parse(
        calls
          .filter(c => c.id === 'call-b')
          .map(c => c.argumentsDelta ?? '')
          .join(''),
      ),
    ).toEqual({ path: 'b.ts' })
    expect(events.at(-1)).toEqual({ type: 'end' })
  })

  it('marks the end of a reply that stopped at the output cap, even with cut-off tool arguments', async () => {
    fetchMock.mockResolvedValue(
      response(
        [
          frame(
            delta({
              tool_calls: [
                { index: 0, id: 'call-a', type: 'function', function: { name: 'write_file', arguments: '{"path":"a.md","content":"long' } },
              ],
            }),
          ),
          frame(delta({}, 'length')),
          'data: [DONE]\n\n',
        ].join(''),
      ),
    )
    const events = await collect(new ChatCompletionsAdapter({ endpoint }).stream(request, signal()))
    expect(events.at(-1)).toEqual({ type: 'end', truncated: true })
  })

  it('bỏ qua chunk keepalive không có choice và không có usage, vẫn báo lỗi nếu thiếu finish_reason', async () => {
    fetchMock.mockResolvedValue(
      response(
        frame({ id: 'chatcmpl-keepalive', choices: [] }) +
          frame(delta({ role: 'assistant', content: 'xanh' })) +
          frame(delta({}, 'stop')) +
          frame({ id: 'chatcmpl-keepalive', choices: [] }) +
          'data: [DONE]\n\n',
        1,
      ),
    )
    expect(await collect(new ChatCompletionsAdapter({ endpoint }).stream(request, signal()))).toEqual([
      { type: 'text-delta', text: 'xanh' },
      { type: 'end' },
    ])

    fetchMock.mockResolvedValue(response(frame({ id: 'chatcmpl-keepalive', choices: [] }) + 'data: [DONE]\n\n', 1))
    await expect(collect(new ChatCompletionsAdapter({ endpoint }).stream(request, signal()))).rejects.toMatchObject({ code: 'invalid_stream' })
  })

  it.each([
    ['DeepSeek', { prompt_tokens: 100, completion_tokens: 4, prompt_cache_hit_tokens: 80, prompt_cache_miss_tokens: 20 }],
    ['OpenAI', { prompt_tokens: 100, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 80 } }],
  ])('reports %s cached input tokens', async (_name, usage) => {
    fetchMock.mockResolvedValue(response(frame(delta({ content: 'ok' }, 'stop')) + frame({ choices: [], usage }) + 'data: [DONE]\n\n', 1))
    expect(await collect(new ChatCompletionsAdapter({ endpoint }).stream(request, signal()))).toContainEqual({
      type: 'usage',
      usage: { inputTokens: 100, outputTokens: 4, cacheReadInputTokens: 80 },
    })
  })

  it('rejects an invalid cached token count', async () => {
    fetchMock.mockResolvedValue(
      response(
        frame(delta({ content: 'ok' }, 'stop')) +
          frame({ choices: [], usage: { prompt_tokens: 1, prompt_cache_hit_tokens: -1 } }) +
          'data: [DONE]\n\n',
        1,
      ),
    )
    await expect(collect(new ChatCompletionsAdapter({ endpoint }).stream(request, signal()))).rejects.toMatchObject({ code: 'invalid_stream' })
  })

  it('streams UTF-8 text and usage across byte boundaries with SSE comments', async () => {
    fetchMock.mockResolvedValue(
      response(
        ': keepalive\r\n\r\n' +
          frame(delta({ role: 'assistant', content: 'Xin chào' })) +
          frame(delta({}, 'stop')) +
          frame({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } }) +
          'data: [DONE]\n\n',
        1,
      ),
    )
    expect(await collect(new ChatCompletionsAdapter({ endpoint }).stream(request, signal()))).toEqual([
      { type: 'text-delta', text: 'Xin chào' },
      { type: 'usage', usage: { inputTokens: 10, outputTokens: 4 } },
      { type: 'end' },
    ])
  })

  it('maps messages, tools, model, configured endpoint and explicit credential headers', async () => {
    fetchMock.mockResolvedValue(response(finish))
    const options = {
      baseUrl: 'https://gateway.example/tenant/',
      endpoint: 'custom/infer?version=2',
      apiKey: 'secret-bearer',
      headers: { 'X-Tenant': 'team-one', 'X-Api-Key': 'secret-header' },
    }
    const adapter = new ChatCompletionsAdapter(options)
    const abortSignal = signal()
    await collect(
      adapter.stream(
        {
          ...request,
          temperature: 0.2,
          contextWindow: 8192,
          messages: [
            { role: 'system', content: 'sys' },
            { role: 'assistant', content: '', toolCalls: [{ id: 'call-a', name: 'read_file', arguments: { path: 'a.ts' } }] },
            { role: 'tool', content: 'file content', toolCallId: 'call-a', toolName: 'read_file' },
          ],
          tools: [{ name: 'read_file', description: 'Read', inputSchema: { type: 'object' } }],
        },
        abortSignal,
      ),
    )
    const [url, init] = fetchMock.mock.calls[0]
    expect(String(url)).toBe('https://gateway.example/tenant/custom/infer?version=2')
    expect(init?.signal).toBe(abortSignal)
    expect(init?.redirect).toBe('manual')
    expect(Object.fromEntries(new Headers(init?.headers))).toEqual({
      accept: 'text/event-stream',
      'content-type': 'application/json',
      authorization: 'Bearer secret-bearer',
      'x-tenant': 'team-one',
      'x-api-key': 'secret-header',
    })
    expect(JSON.parse(String(init?.body))).toEqual({
      model: 'vendor/exact-model:revision',
      stream: true,
      stream_options: { include_usage: true },
      temperature: 0.2,
      messages: [
        { role: 'system', content: 'sys' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [{ id: 'call-a', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }],
        },
        { role: 'tool', content: 'file content', tool_call_id: 'call-a' },
      ],
      tools: [{ type: 'function', function: { name: 'read_file', description: 'Read', parameters: { type: 'object' } } }],
    })
  })

  it.each([
    [401, 'auth', false],
    [403, 'auth', false],
    [404, 'model_not_found', false],
    [429, 'rate_limit', true],
    [500, 'server', true],
    [503, 'server', true],
    [302, 'unknown', false],
    [400, 'unknown', false],
  ])('normalizes HTTP %i without endpoint or model fallback', async (status, code, retryable) => {
    fetchMock.mockResolvedValue(new Response('secret echo', { status, headers: { location: 'https://other.example/v1/chat/completions' } }))
    const error = await collect(new ChatCompletionsAdapter({ endpoint }).stream(request, signal())).catch(e => e)
    expect(error).toBeInstanceOf(ProviderError)
    expect(error).toMatchObject({ code, retryable })
    expect(inspect(error)).not.toContain('secret echo')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0][0])).toBe(endpoint)
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).model).toBe(request.model)
  })

  it.each([
    ['7', 7_000],
    ['0.5', 500],
    [undefined, undefined],
    ['soon', undefined],
  ])('carries Retry-After %s on a rate limit as %s ms', async (header, retryAfterMs) => {
    fetchMock.mockResolvedValue(new Response('', { status: 429, headers: header === undefined ? {} : { 'retry-after': header } }))
    const error = await collect(new ChatCompletionsAdapter({ endpoint }).stream(request, signal())).catch(e => e)
    expect(error).toMatchObject({ code: 'rate_limit', retryable: true })
    expect(error.retryAfterMs).toBe(retryAfterMs)
  })

  it.each([
    ['', 'empty'],
    [frame(delta({ content: 'partial' })), 'missing DONE'],
    ['data: [DONE]\n\n', 'missing finish'],
    ['data: {broken}\n\n', 'broken JSON'],
    [frame({ unexpected: true }) + finish, 'wrong shape'],
    [frame(delta({ content: 42 })) + finish, 'invalid content'],
    [frame(delta({ tool_calls: [{ index: 0, function: { arguments: '{}' } }] })) + finish, 'missing ID'],
    [
      frame(
        delta({
          tool_calls: [
            { index: 0, id: 'a', function: { name: 'read_file', arguments: '{}' } },
            { index: 1, id: 'a', function: { name: 'read_file', arguments: '{}' } },
          ],
        }),
      ) + finish,
      'duplicate IDs',
    ],
    [
      frame(delta({ tool_calls: [{ index: 0, id: 'a', function: { name: 'read_file', arguments: '{}' } }] })) +
        frame(delta({ tool_calls: [{ index: 0, id: 'b', function: { arguments: '' } }] })) +
        finish,
      'changed ID',
    ],
    [frame(delta({ content: 'late' }, 'stop')) + frame(delta({ content: 'extra' })) + 'data: [DONE]\n\n', 'data after finish'],
  ])('rejects invalid stream: %s (%s)', async wire => {
    fetchMock.mockResolvedValue(response(wire))
    const seen: ModelEvent[] = []
    let error: unknown
    try {
      for await (const event of new ChatCompletionsAdapter({ endpoint }).stream(request, signal())) seen.push(event)
    } catch (e) {
      error = e
    }
    expect(error).toBeInstanceOf(ProviderError)
    expect(error).toMatchObject({ code: 'invalid_stream', retryable: false })
    expect((error as Error).message).toMatch(/stream/i)
    expect(seen.some(e => e.type === 'end')).toBe(false)
  })

  // OpenAI-compatible gateways (LiteLLM, OpenRouter, routers) report upstream failures as an
  // `{"error": ...}` chunk after HTTP 200; that is a provider error, not a malformed stream.
  it.each([
    [{ message: 'upstream model gone', type: 'invalid_request_error', code: 'model_not_found' }, 'model_not_found', false],
    [{ message: 'slow down', code: 'rate_limit_exceeded' }, 'rate_limit', true],
    [{ message: 'monthly quota used', type: 'insufficient_quota' }, 'rate_limit', true],
    [{ message: 'bad key', code: 'invalid_api_key' }, 'auth', false],
    [{ message: 'upstream overloaded', type: 'server_error' }, 'server', true],
    [{ message: 'boom', code: 503 }, 'server', true],
    [{ message: 'odd failure' }, 'unknown', false],
    ['plain string failure', 'unknown', false],
  ])('reports mid-stream gateway error %j as a provider error', async (error, code, retryable) => {
    fetchMock.mockResolvedValue(response(frame(delta({ content: 'partial' })) + frame({ error }) + finish))
    const failure = await collect(new ChatCompletionsAdapter({ endpoint }).stream(request, signal())).catch(e => e)
    expect(failure).toBeInstanceOf(ProviderError)
    expect(failure).toMatchObject({ code, retryable })
    const detail = typeof error === 'string' ? error : error.message
    expect(failure.message).toContain(detail)
    expect(failure.message).not.toContain('wrong shape')
  })

  it('keeps the HTTP status of an error reported inside the stream', async () => {
    fetchMock.mockResolvedValue(response(frame({ error: { message: 'no image support', code: 400 } })))
    const failure = await collect(new ChatCompletionsAdapter({ endpoint }).stream(request, signal())).catch(e => e)
    expect(failure).toMatchObject({ code: 'unknown', status: 400 })
  })

  it.each([
    [400, { message: "This model's maximum context length is 8192 tokens.", code: 'context_length_exceeded' }],
    [400, { message: 'prompt is too long: 210000 tokens > 200000 maximum' }],
    [413, { message: 'nope' }],
  ])('tells a request that does not fit the model from other failures (%i, %o)', async (status, error) => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error }), { status, headers: { 'content-type': 'application/json' } }))
    const failure = await collect(new ChatCompletionsAdapter({ endpoint }).stream(request, signal())).catch(e => e)
    expect(failure).toMatchObject({ code: 'context_exceeded', status, retryable: false })
    if (status !== 400) return
    fetchMock.mockResolvedValue(response(frame({ error })))
    expect(await collect(new ChatCompletionsAdapter({ endpoint }).stream(request, signal())).catch(e => e)).toMatchObject({
      code: 'context_exceeded',
    })
  })

  it('redacts, flattens and bounds gateway error details', async () => {
    const message = 'key-bearer leaked\n\u001b[31m' + 'x'.repeat(1000)
    fetchMock.mockResolvedValue(response(frame({ error: { message, type: 'server_error' } })))
    const failure = await collect(new ChatCompletionsAdapter({ endpoint, apiKey: 'key-bearer' }).stream(request, signal())).catch(e => e)
    expect(failure.message).toContain('[REDACTED]')
    expect(failure.message).not.toMatch(/key-bearer|[\n\u001b]/)
    expect(failure.message.length).toBeLessThan(400)
  })

  it('adds a structured JSON error message to HTTP failures but keeps the status classification', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ error: { message: 'all targets skipped: monthly quota 100%', code: 'model_not_found' } }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      }),
    )
    const failure = await collect(new ChatCompletionsAdapter({ endpoint }).stream(request, signal())).catch(e => e)
    expect(failure).toMatchObject({ code: 'server', retryable: true })
    expect(failure.message).toContain('HTTP 503')
    expect(failure.message).toContain('monthly quota 100%')
  })

  it('rejects non-SSE responses', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { headers: { 'content-type': 'application/json' } }))
    await expect(collect(new ChatCompletionsAdapter({ endpoint }).stream(request, signal()))).rejects.toMatchObject({
      code: 'invalid_stream',
      retryable: false,
    })
  })

  it.each(['', '  '])('redacts secrets from transport errors including nested causes with padding %j', async padding => {
    fetchMock.mockRejectedValue(new Error('failed key-bearer key-header', { cause: new Error('key-bearer') }))
    const adapter = new ChatCompletionsAdapter({
      endpoint,
      apiKey: `${padding}key-bearer${padding}`,
      headers: { 'X-Api-Key': `${padding}key-header${padding}` },
    })
    const error = await collect(adapter.stream(request, signal())).catch(e => e)
    expect(error).toBeInstanceOf(ProviderError)
    expect(error.message).toContain('[REDACTED]')
    expect(inspect(error)).not.toMatch(/key-bearer|key-header/)
  })

  it('normalizes connection failure', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'))
    await expect(collect(new ChatCompletionsAdapter({ endpoint }).stream(request, signal()))).rejects.toMatchObject({
      code: 'unavailable',
      retryable: true,
    })
  })

  it('uses only the explicit key while ambient credentials are present', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'ambient-key')
    try {
      fetchMock.mockImplementation(async () => response(finish))
      await collect(new ChatCompletionsAdapter({ endpoint, apiKey: 'config-key' }).stream(request, signal()))
      await collect(new ChatCompletionsAdapter({ endpoint }).stream(request, signal()))
      expect(fetchMock.mock.calls.map(([, init]) => new Headers(init?.headers).get('authorization'))).toEqual(['Bearer config-key', null])
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it.each([
    { baseUrl: 'https://gateway.example/v1' },
    { endpoint: '/chat/completions' },
    { endpoint: 'file:///tmp/gateway' },
    { endpoint: 'https://user:password@gateway.example/infer' },
    { endpoint, headers: { Host: 'other.example' } },
    { endpoint, headers: { Authorization: 'Bearer literal-key' } },
    { endpoint, apiKey: '' },
    { endpoint, apiKey: '  ' },
    { endpoint, apiKey: 'secret\r\nInjected: yes' },
    { endpoint, headers: { 'X-Api-Key': { env: 'OLD_KEY' } } },
    { endpoint, headers: { 'Content-Type': 'text/plain' } },
    { endpoint, headers: { 'X-Tenant': 'team\r\nInjected: yes' } },
  ])('rejects unsafe or ambiguous configuration before network use: %j', async options => {
    expect(() => new ChatCompletionsAdapter(options as ConstructorParameters<typeof ChatCompletionsAdapter>[0])).toThrow(ConfigError)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('cancels the response reader when the consumer stops early', async () => {
    const cancel = vi.fn()
    fetchMock.mockResolvedValue(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(frame(delta({ content: 'hi' }))))
          },
          cancel,
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      ),
    )
    for await (const event of new ChatCompletionsAdapter({ endpoint }).stream(request, signal())) {
      expect(event).toEqual({ type: 'text-delta', text: 'hi' })
      break
    }
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it('does not send an already aborted request', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(collect(new ChatCompletionsAdapter({ endpoint }).stream(request, controller.signal))).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each([
    frame(delta({ content: 'first' })) + frame(delta({ content: 'after abort' })) + finish,
    frame(delta({ content: 'first', tool_calls: [{ index: 0, id: 'call-a', function: { name: 'read_file', arguments: '{}' } }] })) + finish,
  ])('stops buffered events immediately when aborted after a delta (%#)', async wire => {
    fetchMock.mockResolvedValue(response(wire, 10000))
    const controller = new AbortController()
    const seen: ModelEvent[] = []
    const run = async () => {
      for await (const event of new ChatCompletionsAdapter({ endpoint }).stream(request, controller.signal)) {
        seen.push(event)
        controller.abort()
      }
    }
    await expect(run()).rejects.toMatchObject({ name: 'AbortError' })
    expect(seen).toEqual([{ type: 'text-delta', text: 'first' }])
  })

  it('reports the model that served the reply', async () => {
    const served = finish.replace('"choices"', '"model":"other-model","choices"')
    expect(served).not.toBe(finish)
    fetchMock.mockResolvedValue(response(frame({ ...(delta({ content: 'ok' }) as object), model: 'keepalive' }) + served))
    const events = await collect(new ChatCompletionsAdapter({ endpoint }).stream(request, signal()))
    expect(events.at(-1)).toEqual({ type: 'end', servedModel: 'other-model' })
  })

  it('sends image data as image parts and plain messages as plain text', async () => {
    fetchMock.mockResolvedValue(response(frame(delta({ content: 'ok' })) + finish))
    const image = { sha256: 'a'.repeat(64), mediaType: 'image/png' as const, width: 1, height: 1, bytes: 1, name: 'a.png' }
    await collect(
      new ChatCompletionsAdapter({ endpoint }).stream(
        {
          ...request,
          messages: [
            { role: 'user', content: 'plain' },
            { role: 'user', content: 'look', images: [{ ...image, data: 'QUJD' }, image] },
            { role: 'user', content: 'no data', images: [image] },
          ],
        },
        signal(),
      ),
    )
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).messages).toEqual([
      { role: 'user', content: 'plain' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'look' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } },
        ],
      },
      { role: 'user', content: 'no data' },
    ])
  })

  it('asks for token counts, unless told not to', async () => {
    fetchMock.mockImplementation(async () =>
      response(frame(delta({}, 'stop')) + frame({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 2 } }) + 'data: [DONE]\n\n'),
    )
    expect(await collect(new ChatCompletionsAdapter({ endpoint }).stream(request, signal()))).toContainEqual({
      type: 'usage',
      usage: { inputTokens: 3, outputTokens: 2 },
    })
    await collect(new ChatCompletionsAdapter({ endpoint, includeUsage: false }).stream(request, signal()))
    const [asked, silent] = fetchMock.mock.calls.map(([, init]) => JSON.parse(init!.body as string))
    expect(asked.stream_options).toEqual({ include_usage: true })
    expect(silent).not.toHaveProperty('stream_options')
  })

  it('sends the request output cap as max_tokens', async () => {
    fetchMock.mockResolvedValue(response(frame(delta({ content: 'ok' })) + finish))
    await collect(new ChatCompletionsAdapter({ endpoint }).stream({ ...request, maxOutputTokens: 4096 }, signal()))
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).max_tokens).toBe(4096)
  })

  it('treats null tool_calls in a delta as absent, as some compatible servers send it', async () => {
    fetchMock.mockResolvedValue(
      response(frame(delta({ role: 'assistant', content: null, tool_calls: null })) + frame(delta({ content: 'hi', tool_calls: null })) + finish),
    )
    const events = await collect(new ChatCompletionsAdapter({ endpoint }).stream(request, signal()))
    expect(events.filter(e => e.type === 'text-delta')).toEqual([{ type: 'text-delta', text: 'hi' }])
  })
})
