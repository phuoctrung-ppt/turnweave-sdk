import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AnthropicAdapter } from './anthropic.js'
import { GeminiAdapter } from './gemini.js'
import { OpenAIResponsesAdapter } from './openai-responses.js'
import type { ModelRequest } from '../contracts/model.js'
import { collect, fixture, nativeContract, nativeRequest, sse } from './native-contract.test-support.js'

nativeContract({
  protocol: 'anthropic', endpoint: 'https://anthropic.example/v1/messages', authHeader: 'x-api-key',
  create: () => new AnthropicAdapter({ endpoint: 'https://anthropic.example/v1/messages', apiKey: 't09-secret-key', maxTokens: 4096 }),
  assertBody: body => expect(body).toMatchObject({ model: 'exact-model', stream: true, max_tokens: 4096, system: 'system rules',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    tools: [{ name: 'list_dir', input_schema: { type: 'object' } }],
  }),
  assertReplay: (body, opaque) => expect(body.messages.slice(1)).toEqual([
    { role: 'assistant', content: opaque },
    { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'call-1', content: 'first result' },
      { type: 'tool_result', tool_use_id: 'call-2', content: 'second result' },
    ] },
  ]),
})

describe('Anthropic cache usage', () => {
  const fetchMock = vi.fn<typeof fetch>()
  beforeEach(() => vi.stubGlobal('fetch', fetchMock))
  afterEach(() => vi.unstubAllGlobals())

  it('adds ephemeral five-minute cache control only to explicitly hinted stable system blocks', async () => {
    fetchMock.mockResolvedValue(sse(fixture('anthropic', 'text').events))
    const request = {
      ...nativeRequest,
      cacheHints: { policy: 'stable-prefix-v1', messageIndices: [0] },
    } as ModelRequest

    await collect(new AnthropicAdapter({ endpoint: 'https://anthropic.example/v1/messages', maxTokens: 128 }), request)

    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body))
    expect(body.system).toEqual([{
      type: 'text', text: 'system rules', cache_control: { type: 'ephemeral', ttl: '5m' },
    }])
  })

  it('emits no more than four cache breakpoints from stable system messages', async () => {
    fetchMock.mockResolvedValue(sse(fixture('anthropic', 'text').events))
    const request = {
      ...nativeRequest,
      messages: [
        { role: 'system' as const, content: 'stable one' },
        { role: 'system' as const, content: 'stable two' },
        { role: 'system' as const, content: 'stable three' },
        { role: 'system' as const, content: 'stable four' },
        { role: 'system' as const, content: 'stable five' },
        { role: 'user' as const, content: 'dynamic question' },
      ],
      cacheHints: { policy: 'stable-prefix-v1', messageIndices: [0, 1, 2, 3, 4, 5] },
    } as ModelRequest

    await collect(new AnthropicAdapter({ endpoint: 'https://anthropic.example/v1/messages', maxTokens: 128 }), request)

    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body))
    expect(body.system.filter((block: { cache_control?: unknown }) => block.cache_control)).toHaveLength(4)
    expect(body.messages[0].content[0].cache_control).toBeUndefined()
  })

  it('reports cache counters separately while input tokens include cached tokens', async () => {
    const events = fixture('anthropic').events
    events[0].message.usage = {
      input_tokens: 10,
      cache_read_input_tokens: 60,
      cache_creation_input_tokens: 10,
      output_tokens: 0,
    }
    fetchMock.mockResolvedValue(sse(events))

    const result = await collect(new AnthropicAdapter({
      endpoint: 'https://anthropic.example/v1/messages', maxTokens: 128,
    }))

    expect(result.find(event => event.type === 'usage')).toEqual({ type: 'usage', usage: {
      inputTokens: 80, cacheReadInputTokens: 60, cacheWriteInputTokens: 10, outputTokens: 5,
    } })
  })
})

describe('native output caps', () => {
  const fetchMock = vi.fn<typeof fetch>()
  beforeEach(() => { fetchMock.mockReset(); vi.stubGlobal('fetch', fetchMock) })
  afterEach(() => vi.unstubAllGlobals())
  const capped = { ...nativeRequest, maxOutputTokens: 2048 } as ModelRequest
  const sent = () => JSON.parse(String(fetchMock.mock.calls[0][1]?.body))

  it('anthropic sends the smaller of the configured maxTokens and the request cap', async () => {
    fetchMock.mockResolvedValue(sse(fixture('anthropic', 'text').events))
    await collect(new AnthropicAdapter({ endpoint: 'https://anthropic.example/v1/messages', maxTokens: 8192 }), capped)
    expect(sent().max_tokens).toBe(2048)
  })

  it('anthropic keeps a configured maxTokens below the request cap', async () => {
    fetchMock.mockResolvedValue(sse(fixture('anthropic', 'text').events))
    await collect(new AnthropicAdapter({ endpoint: 'https://anthropic.example/v1/messages', maxTokens: 1024 }), capped)
    expect(sent().max_tokens).toBe(1024)
  })

  it('gemini sends generationConfig.maxOutputTokens', async () => {
    fetchMock.mockResolvedValue(sse(fixture('gemini', 'text').events))
    await collect(new GeminiAdapter({ endpoint: 'https://gemini.example/v1beta/models/{model}:streamGenerateContent?alt=sse' }), { ...capped, temperature: 0.2 })
    expect(sent().generationConfig).toEqual({ temperature: 0.2, maxOutputTokens: 2048 })
  })

  it('openai responses sends max_output_tokens', async () => {
    fetchMock.mockResolvedValue(sse(fixture('openai-responses', 'text').events))
    await collect(new OpenAIResponsesAdapter({ endpoint: 'https://openai.example/v1/responses' }), capped)
    expect(sent().max_output_tokens).toBe(2048)
  })
})
