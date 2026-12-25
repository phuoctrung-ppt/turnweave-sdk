import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GeminiAdapter } from './gemini.js'
import { assistantFrom, collect, fixture, nativeRequest, sse } from './native-contract.test-support.js'
import type { ModelMessage, ModelRequest } from '../contracts/model.js'

const PLACEHOLDER = 'skip_thought_signature_validator'
const fetchMock = vi.fn<typeof fetch>()
beforeEach(() => { fetchMock.mockReset(); vi.stubGlobal('fetch', fetchMock) })
afterEach(() => vi.unstubAllGlobals())

async function sentContents(model: string, messages: ModelMessage[]): Promise<any[]> {
  fetchMock.mockResolvedValue(sse(fixture('gemini').events, 64))
  const provider = new GeminiAdapter({ endpoint: 'https://gemini.example/v1beta/models/{model}:streamGenerateContent?alt=sse', apiKey: 'k' })
  const request: ModelRequest = { model, messages: [{ role: 'user', content: 'go' }, ...messages], tools: [] }
  await collect(provider, request)
  return JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).contents
}
const runtimeCalls = (...ids: string[]): ModelMessage[] => [
  { role: 'assistant', content: '', toolCalls: ids.map(id => ({ id, name: 'run_command', arguments: { command: 'npm test' } })) },
  ...ids.map(id => ({ role: 'tool', toolCallId: id, toolName: 'run_command', content: 'ok' }) as ModelMessage),
]

describe('gemini thought signatures for runtime-made calls', () => {
  it.each(['gemini-3-pro-preview', 'models/gemini-3.1-pro-preview'])('marks the call for %s', async model => {
    const parts = (await sentContents(model, runtimeCalls('recheck-1')))[1].parts
    expect(parts[0]).toMatchObject({ functionCall: { id: 'recheck-1' }, thoughtSignature: PLACEHOLDER })
  })

  it.each(['gemini-2.5-pro', 'gemini-1.5-flash', 'models/gemini-2.0-flash', 'gemini-flash-latest', 'custom-model'])('leaves %s unchanged', async model => {
    const parts = (await sentContents(model, runtimeCalls('recheck-1')))[1].parts
    expect(JSON.stringify(parts)).not.toContain('thoughtSignature')
  })

  it('marks only the first of two calls in one message', async () => {
    const parts = (await sentContents('gemini-3-pro-preview', runtimeCalls('a', 'b')))[1].parts
    expect(parts.map((p: any) => p.thoughtSignature)).toEqual([PLACEHOLDER, undefined])
  })

  it('never touches a message that carries native state', async () => {
    const wire = fixture('gemini')
    const provider = new GeminiAdapter({ endpoint: 'https://gemini.example/v1beta/models/{model}:streamGenerateContent?alt=sse', apiKey: 'k' })
    fetchMock.mockResolvedValueOnce(sse(wire.events)).mockResolvedValueOnce(sse(fixture('gemini', 'text').events))
    const model = 'gemini-3-pro-preview'
    const assistant = JSON.parse(JSON.stringify(assistantFrom(await collect(provider, { ...nativeRequest, model })))) as ModelMessage
    await collect(provider, { ...nativeRequest, model, messages: [...nativeRequest.messages, assistant,
      { role: 'tool', toolCallId: 'call-1', toolName: 'list_dir', content: 'a' }, { role: 'tool', toolCallId: 'call-2', toolName: 'list_dir', content: 'b' }] })
    const sent = JSON.parse(String(fetchMock.mock.calls[1][1]?.body)).contents[1]
    expect(sent).toEqual(wire.opaque)
    expect(JSON.stringify(sent)).not.toContain(PLACEHOLDER)
  })
})
