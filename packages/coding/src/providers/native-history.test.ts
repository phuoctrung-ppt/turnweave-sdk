import { lifecycleControlEvents } from '../test-utils/lifecycle.test-support.js'
import { afterEach, expect, it, vi } from 'vitest'
import { Agent } from '../agent/core.js'
import { ChatCompletionsAdapter } from './chat-completions.js'
import { OllamaAdapter } from './ollama.js'
import type { ModelRequest, ProviderState } from '../contracts/model.js'

const state: ProviderState = {
  version: 1, provider: 'anthropic', model: 'model', endpoint: 'https://example.test/messages',
  data: [{ type: 'thinking', thinking: 'opaque', signature: 'signature==' }],
  text: 'answer', toolCalls: [],
}
afterEach(() => vi.unstubAllGlobals())

it('core retains opaque provider state verbatim for the next turn', async () => {
  const requests: ModelRequest[] = []
  const agent = new Agent({ async *stream(request) {
    const control = lifecycleControlEvents(request); if (control) { yield* control; return }

    requests.push(structuredClone(request))
    yield { type: 'text-delta', text: 'answer' }
    yield { type: 'end', providerState: state }
  } }, { model: 'model' })
  await agent.chat('first')
  await agent.chat('next')
  expect(requests[1].messages.find(m => m.role === 'assistant' && m.providerState)).toMatchObject({ providerState: state })
})

it.each([
  () => new ChatCompletionsAdapter({ endpoint: 'https://example.test/completions' }),
  () => new OllamaAdapter({ host: 'http://localhost:11434' }),
])('legacy adapters reject native opaque history before sending it (%#)', async create => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  await expect((async () => {
    for await (const _event of create().stream({ model: 'model', tools: [], messages: [
      { role: 'assistant', content: 'answer', providerState: state },
    ] }, new AbortController().signal)) { /* drain */ }
  })()).rejects.toMatchObject({ code: 'incompatible_history', retryable: false })
  expect(fetch).not.toHaveBeenCalled()
})
