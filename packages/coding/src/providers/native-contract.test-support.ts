import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { ProviderError, type ModelEvent, type ModelMessage, type ModelRequest, type ProviderAdapter } from '../contracts/model.js'

export const nativeRequest: ModelRequest = {
  model: 'exact-model', messages: [{ role: 'system', content: 'system rules' }, { role: 'user', content: 'hello' }],
  tools: [{ name: 'list_dir', description: 'List directory', inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }],
}
export function fixture(protocol: string, name = 'conversation'): { events: any[]; opaque: unknown } {
  return JSON.parse(readFileSync(new URL(`../../../../tests/fixtures/${protocol}/${name}.json`, import.meta.url), 'utf8'))
}
export function sse(events: unknown[], size = 5, close = true, cancel = () => {}): Response {
  const bytes = new TextEncoder().encode(events.map(event => `data: ${JSON.stringify(event)}\r\n\r\n`).join(''))
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (let offset = 0; offset < bytes.length; offset += size) controller.enqueue(bytes.slice(offset, offset + size))
      if (close) controller.close()
    }, cancel,
  }), { headers: { 'content-type': 'text/event-stream' } })
}
export async function collect(provider: ProviderAdapter, request = nativeRequest, signal = new AbortController().signal) {
  const events: ModelEvent[] = []
  for await (const event of provider.stream(request, signal)) events.push(event)
  return events
}
export function assistantFrom(events: ModelEvent[]): ModelMessage {
  const calls = new Map<string, { id: string; name: string; args: string }>()
  for (const event of events) if (event.type === 'tool-call-delta') {
    const call = calls.get(event.id) ?? { id: event.id, name: '', args: '' }
    call.name = event.name ?? call.name
    call.args += event.argumentsDelta ?? ''
    calls.set(call.id, call)
  }
  const end = events.find(event => event.type === 'end')
  return { role: 'assistant', content: events.filter(e => e.type === 'text-delta').map(e => e.text).join(''),
    toolCalls: [...calls.values()].map(c => ({ id: c.id, name: c.name, arguments: JSON.parse(c.args) })),
    providerState: end?.providerState,
  }
}

interface ContractOptions {
  protocol: string
  endpoint: string
  create: () => ProviderAdapter
  authHeader: string
  assertBody: (body: any) => void
  assertReplay: (body: any, opaque: unknown) => void
}

export function nativeContract(options: ContractOptions) {
  describe(`${options.protocol} native contract`, () => {
    const fetchMock = vi.fn<typeof fetch>()
    beforeEach(() => { fetchMock.mockReset(); vi.stubGlobal('fetch', fetchMock); vi.stubEnv('T09_API_KEY', 'ambient-key-that-must-not-be-used') })
    afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

    it('normalizes UTF-8 text, distinct same-name tool calls, arguments, usage and completion', async () => {
      fetchMock.mockResolvedValue(sse(fixture(options.protocol).events, 1))
      const events = await collect(options.create())
      const assistant = assistantFrom(events)
      expect(assistant).toMatchObject({ content: 'Xin chào', toolCalls: [
        { id: 'call-1', name: 'list_dir', arguments: { path: '.' } },
        { id: 'call-2', name: 'list_dir', arguments: { path: 'src' } },
      ] })
      expect(events.filter(e => e.type === 'end')).toHaveLength(1)
      expect(events.filter(e => e.type === 'usage').at(-1)).toEqual({ type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } })
      expect(events.filter(e => e.type === 'text-delta').map(e => e.text).join('')).not.toContain('opaque-thinking')
      expect(String(fetchMock.mock.calls[0][0])).toBe(options.endpoint)
      expect(fetchMock.mock.calls[0][1]?.redirect).toBe('manual')
      expect(new Headers(fetchMock.mock.calls[0][1]?.headers).get(options.authHeader)).toContain('t09-secret-key')
      options.assertBody(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)))
    })

    it('round-trips opaque reasoning/signatures and linked tool results through serialized history', async () => {
      const wire = fixture(options.protocol)
      fetchMock.mockResolvedValueOnce(sse(wire.events)).mockResolvedValueOnce(sse(fixture(options.protocol, 'text').events))
      const assistant = JSON.parse(JSON.stringify(assistantFrom(await collect(options.create())))) as ModelMessage
      expect(assistant.role === 'assistant' && assistant.providerState?.data).toEqual(wire.opaque)
      const messages: ModelMessage[] = [...nativeRequest.messages, assistant,
        { role: 'tool', toolCallId: 'call-1', toolName: 'list_dir', content: 'first result' },
        { role: 'tool', toolCallId: 'call-2', toolName: 'list_dir', content: 'second result' },
      ]
      await collect(options.create(), { ...nativeRequest, messages })
      options.assertReplay(JSON.parse(String(fetchMock.mock.calls[1][1]?.body)), wire.opaque)
    })

    it.each(['provider', 'model', 'endpoint', 'edited'] as const)('rejects incompatible opaque history (%s) before network use', async change => {
      fetchMock.mockResolvedValueOnce(sse(fixture(options.protocol).events))
      const message = assistantFrom(await collect(options.create()))
      if (message.role !== 'assistant' || !message.providerState) throw new Error('missing provider state')
      if (change === 'edited') message.content = 'edited content'
      else message.providerState[change] = 'different'
      fetchMock.mockClear()
      await expect(collect(options.create(), { ...nativeRequest, messages: [...nativeRequest.messages, message] }))
        .rejects.toMatchObject({ code: 'incompatible_history', retryable: false })
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('closes the response reader on early consumer return', async () => {
      const cancel = vi.fn()
      fetchMock.mockResolvedValue(sse(fixture(options.protocol).events, 100000, false, cancel))
      for await (const _event of options.create().stream(nativeRequest, new AbortController().signal)) break
      expect(cancel).toHaveBeenCalledTimes(1)
    })

    it('closes the response reader and emits no buffered events after cancellation', async () => {
      const cancel = vi.fn()
      fetchMock.mockResolvedValue(sse(fixture(options.protocol).events, 100000, false, cancel))
      const controller = new AbortController()
      const seen: ModelEvent[] = []
      await expect((async () => {
        for await (const event of options.create().stream(nativeRequest, controller.signal)) { seen.push(event); controller.abort() }
      })()).rejects.toMatchObject({ name: 'AbortError' })
      expect(seen).toHaveLength(1)
      expect(cancel).toHaveBeenCalledTimes(1)
    })

    it('does not send an already cancelled request', async () => {
      await expect(collect(options.create(), nativeRequest, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it.each([401, 429, 503])('normalizes HTTP %i without leaking keys or retrying', async status => {
      fetchMock.mockResolvedValue(new Response('t09-secret-key', { status }))
      const error = await collect(options.create()).catch(e => e)
      expect(error).toBeInstanceOf(ProviderError)
      expect(error).toMatchObject({ code: status === 401 ? 'auth' : status === 429 ? 'rate_limit' : 'server', retryable: status !== 401 })
      expect(error.message).not.toContain('t09-secret-key')
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it('redacts transport errors and nested causes', async () => {
      fetchMock.mockRejectedValue(new Error('fetch failed t09-secret-key', { cause: new Error('t09-secret-key') }))
      const error = await collect(options.create()).catch(e => e)
      expect(error).toMatchObject({ code: 'unavailable', retryable: true })
      expect(error.message).toContain('[REDACTED]')
      expect(error.cause).toBeUndefined()
    })

    it.each(['json', 'truncated', 'wrong-shape'])('rejects invalid stream: %s', async kind => {
      fetchMock.mockResolvedValue(kind === 'json'
        ? new Response('data: {broken}\n\n', { headers: { 'content-type': 'text/event-stream' } })
        : sse(kind === 'truncated' ? fixture(options.protocol).events.slice(0, -1) : [{ wrong: true }]))
      await expect(collect(options.create())).rejects.toMatchObject({ code: 'invalid_stream', retryable: false })
    })
  })
}
