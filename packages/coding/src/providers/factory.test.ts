import { describe, expect, it, vi } from 'vitest'
import type { ReasoningEffort } from '../contracts/model.js'
import { catalogEntries, checkCredential, createAdapter, type ProviderEntry } from './factory.js'

const settings = {
  ollama: { host: 'http://localhost:11434', model: 'local-model', embedModel: 'x' },
  providers: {
    cloud: { type: 'anthropic' as const, endpoint: 'https://api.example.com/v1/messages', model: 'claude-test', apiKey: 'cloud-secret', maxTokens: 512 },
  },
}

describe('provider catalog', () => {
  it('preserves user-configured pricing for Ollama and declared providers', () => {
    const pricing = { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cacheReadUsdPerMillion: 0.25 }
    const entries = catalogEntries({
      ollama: { host: 'http://localhost:11434', model: 'local-model', pricing },
      providers: { cloud: { ...settings.providers.cloud, pricing } },
    })

    expect(entries[0].pricing).toEqual(pricing)
    expect(entries[1].pricing).toEqual(pricing)
  })

  it('luôn đặt ollama đầu tiên, sau đó là provider khai báo', () => {
    const entries = catalogEntries(settings)
    expect(entries.map(entry => entry.id)).toEqual(['ollama', 'cloud'])
    expect(entries[0]).toMatchObject({ type: 'ollama', endpoint: 'http://localhost:11434', model: 'local-model' })
    expect(entries[1]).toMatchObject({ type: 'anthropic', model: 'claude-test' })
  })
})

describe('createAdapter', () => {
  it('tạo adapter cho từng loại được hỗ trợ', () => {
    const base = { id: 'p', endpoint: 'https://api.example.com/x', model: 'm', apiKey: 'secret', maxTokens: 10 }
    const geminiEndpoint = 'https://generativelanguage.example/v1beta/models/{model}:streamGenerateContent?alt=sse'
    for (const type of ['openai-responses', 'anthropic', 'chat-completions', 'gemini'] as const) {
      const adapter = createAdapter({ ...base, type, ...(type === 'gemini' && { endpoint: geminiEndpoint }) })
      expect(typeof adapter.stream).toBe('function')
    }
    expect(createAdapter({ id: 'ollama', type: 'ollama', endpoint: 'http://localhost:1', model: 'm' }).stream).toBeTypeOf('function')
  })
})

describe('reasoning effort on the wire', () => {
  const run = async (type: ProviderEntry['type'], reasoningEffort?: ReasoningEffort) => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('', { status: 400 }))
    const adapter = createAdapter({ id: 'p', type, endpoint: 'https://api.example.com/x', model: 'm' })
    let error: unknown
    try {
      for await (const _ of adapter.stream({ model: 'm', messages: [{ role: 'user', content: 'hi' }], tools: [], reasoningEffort }, new AbortController().signal)) { /* drain */ }
    } catch (caught) { error = caught }
    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body))
    fetchMock.mockRestore()
    return { body, error }
  }

  it('is reasoning_effort for chat completions and reasoning.effort for OpenAI Responses', async () => {
    expect((await run('chat-completions', 'low')).body.reasoning_effort).toBe('low')
    expect((await run('openai-responses', 'xhigh')).body.reasoning).toEqual({ effort: 'xhigh' })
  })

  it('is absent when the request does not carry one', async () => {
    expect((await run('chat-completions')).body).not.toHaveProperty('reasoning_effort')
    expect((await run('openai-responses')).body).not.toHaveProperty('reasoning')
  })

  it('reports the HTTP status, so a refused level can be told apart', async () => {
    expect((await run('chat-completions', 'low')).error).toMatchObject({ status: 400 })
    expect((await run('openai-responses', 'low')).error).toMatchObject({ status: 400 })
  })
})

describe('checkCredential', () => {
  const entry: ProviderEntry = { id: 'cloud', type: 'gemini', endpoint: 'https://g.example', model: 'm', apiKey: 'cloud-secret' }

  it('báo key rỗng trong config với chỉ dẫn sửa mà không lộ giá trị', () => {
    const result = checkCredential({ ...entry, apiKey: '  ' })
    expect(result.ok).toBe(false)
    expect(result.detail).toContain('apiKey')
    expect(result.detail).toContain('config')
  })

  it('báo đã có credential nhưng không lộ giá trị', () => {
    const result = checkCredential(entry)
    expect(result.ok).toBe(true)
    expect(result.detail).not.toContain('cloud-secret')
  })

  it('provider không cần key thì luôn ok', () => {
    expect(checkCredential({ ...entry, apiKey: undefined })).toEqual({ ok: true, detail: 'no API key required' })
  })
})

describe('apiKey from user config', () => {
  it('checkCredential chấp nhận apiKey trong config mà không lộ giá trị', () => {
    const entry: ProviderEntry = { id: 'omni', type: 'chat-completions', endpoint: 'http://localhost:3200/v1/chat/completions', model: 'm', apiKey: 'sk-secret-value' }
    const result = checkCredential(entry)
    expect(result.ok).toBe(true)
    expect(result.detail).not.toContain('sk-secret-value')
  })

  it('gửi apiKey của config trong header Authorization', async () => {
    const seen: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      seen.push(new Headers(init.headers).get('authorization') ?? '')
      const body = 'data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":null}]}\r\n\r\n'
        + 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\r\n\r\ndata: [DONE]\r\n\r\n'
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
    }))
    try {
      const entry: ProviderEntry = { id: 'omni', type: 'chat-completions', endpoint: 'http://localhost:3200/v1/chat/completions', model: 'm', apiKey: 'sk-secret-value' }
      const adapter = createAdapter(entry)
      const controller = new AbortController()
      for await (const _ of adapter.stream({ model: 'm', messages: [{ role: 'user', content: 'hi' }], tools: [] }, controller.signal)) { /* drain */ }
      expect(seen).toEqual(['Bearer sk-secret-value'])
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
