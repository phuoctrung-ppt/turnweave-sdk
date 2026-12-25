import { afterEach, describe, expect, it, vi } from 'vitest'
import { inspect } from 'node:util'
import { NativeTransport } from './native-http.js'
import { ConfigError } from '../config/schema.js'

const endpoint = 'https://provider.example/infer'
async function drain(transport: NativeTransport) {
  for await (const _ of transport.stream({}, new AbortController().signal)) { /* drain */ }
}

describe('NativeTransport credentials', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

  it.each(['authorization', 'x-api-key', 'x-goog-api-key'] as const)('sends explicit %s key and permits keyless local gateways despite ambient keys', async auth => {
    vi.stubEnv('OPENAI_API_KEY', 'ambient-key')
    vi.stubEnv('ANTHROPIC_API_KEY', 'ambient-key')
    vi.stubEnv('GEMINI_API_KEY', 'ambient-key')
    const sent: (string | null)[] = []
    vi.stubGlobal('fetch', async (_: unknown, init: RequestInit) => {
      sent.push(new Headers(init.headers).get(auth))
      return new Response('data: {}\n\n', { headers: { 'content-type': 'text/event-stream' } })
    })
    await drain(new NativeTransport({ endpoint, apiKey: 'config-key' }, auth))
    await drain(new NativeTransport({ endpoint }, auth))
    expect(sent).toEqual([auth === 'authorization' ? 'Bearer config-key' : 'config-key', null])
  })

  it.each(['', '  '])('redacts explicit key and credential headers from nested errors with padding %j', async padding => {
    vi.stubGlobal('fetch', async () => { throw new Error('fetch failed config-key header-secret', { cause: new Error('header-secret') }) })
    const error = await drain(new NativeTransport({ endpoint, apiKey: `${padding}config-key${padding}`, headers: { 'X-Gateway-Token': `${padding}header-secret${padding}` } }, 'authorization')).catch(error => error)
    expect(error).toMatchObject({ code: 'unavailable', retryable: true })
    expect(error.message).toContain('[REDACTED]')
    expect(inspect(error)).not.toMatch(/config-key|header-secret/)
  })

  it.each([
    { endpoint, apiKey: '' },
    { endpoint, apiKey: '  ' },
    { endpoint, apiKey: 'key\r\nInjected: yes' },
    { endpoint, headers: { 'X-Gateway-Token': { env: 'OLD_KEY' } } },
  ])('rejects invalid credentials before a request: %j', options => {
    expect(() => new NativeTransport(options as ConstructorParameters<typeof NativeTransport>[0], 'authorization')).toThrow(ConfigError)
  })
})
