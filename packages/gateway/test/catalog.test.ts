import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChatCompletionsAdapter, ConfigError, createGateway, createModelCatalog, type ClientTool, type ProviderDefinition } from '@turnweave/gateway'

const adapter = (host: string, apiKey?: string) => new ChatCompletionsAdapter({ endpoint: `https://${host}.example/v1`, apiKey })
const main: ProviderDefinition = {
  id: 'main',
  name: 'Main',
  adapter: adapter('main', 'key-main'),
  models: ['small', { id: 'large', contextWindow: 200_000, capabilities: { vision: true } }],
}
const local: ProviderDefinition = { id: 'local', adapter: adapter('local'), models: ['coder', 'chat'], defaultModel: 'chat' }

describe('a catalog of models', () => {
  it('selects any model of a provider with the same adapter', () => {
    const catalog = createModelCatalog([main, local])
    const large = catalog.select({ provider: 'main', model: 'large' })
    expect(large).toEqual({
      model: 'large',
      provider: main.adapter,
      info: { id: 'large', contextWindow: 200_000, capabilities: { vision: true } },
      choice: { provider: 'main', model: 'large' },
    })
    expect(catalog.select({ provider: 'main', model: 'small' }).provider).toBe(large.provider)
  })

  it('takes the default model of the provider when none is named', () => {
    const catalog = createModelCatalog([main, local])
    expect(catalog.select({ provider: 'main' }).choice).toEqual({ provider: 'main', model: 'small' })
    expect(catalog.select({ provider: 'local' }).choice).toEqual({ provider: 'local', model: 'chat' })
  })

  it('never replaces an unknown provider or model', () => {
    const catalog = createModelCatalog([main, local])
    expect(() => catalog.select({ provider: 'local', model: 'large' })).toThrow(ConfigError)
    expect(() => catalog.select({ provider: 'local', model: '' })).toThrow(ConfigError)
    expect(() => catalog.select({ provider: 'gone' })).toThrow(ConfigError)
    expect(() => catalog.select({ provider: 'toString' })).toThrow(ConfigError)
  })

  it('lists what a menu needs, without keys, and cannot be changed from outside', () => {
    const catalog = createModelCatalog([main, local])
    const list = catalog.list()
    expect(list).toEqual([
      { id: 'main', name: 'Main', models: [{ id: 'small' }, main.models[1]], defaultModel: 'small' },
      { id: 'local', models: [{ id: 'coder' }, { id: 'chat' }], defaultModel: 'chat' },
    ])
    expect(JSON.stringify(list)).not.toContain('key-main')
    list[0].models.length = 0
    catalog.select({ provider: 'main', model: 'large' }).info.capabilities!.vision = false
    expect(catalog.select({ provider: 'main', model: 'large' }).info.capabilities).toEqual({ vision: true })
  })

  it.each<[string, ProviderDefinition[]]>([
    ['an empty provider ID', [{ ...main, id: ' ' }]],
    ['a repeated provider ID', [main, { ...local, id: 'main' }]],
    ['no models', [{ ...main, models: [] }]],
    ['an empty model ID', [{ ...main, models: [''] }]],
    ['a repeated model ID', [{ ...main, models: ['a', { id: 'a' }] }]],
    ['a default that is not listed', [{ ...main, defaultModel: 'coder' }]],
    ['a broken context window', [{ ...main, models: [{ id: 'a', contextWindow: 0 }] }]],
  ])('refuses %s', (_, providers) => {
    expect(() => createModelCatalog(providers)).toThrow()
  })
})

describe('switching in a conversation', () => {
  afterEach(() => vi.unstubAllGlobals())

  /** Answers with its thoughts and records where each request went. */
  function serve(...deltas: object[]) {
    const sent: { url: string; key: string | null; model: string; text: string }[] = []
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const text = init.body as string
      sent.push({ url, key: new Headers(init.headers).get('authorization'), model: JSON.parse(text).model, text })
      const delta = deltas.shift() ?? { reasoning_content: `thought ${sent.length}`, content: `answer ${sent.length}` }
      const chunks = [{ choices: [{ index: 0, delta, finish_reason: null }] }, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }]
      return new Response([...chunks.map(chunk => JSON.stringify(chunk)), '[DONE]'].map(data => `data: ${data}\n\n`).join(''), {
        headers: { 'content-type': 'text/event-stream' },
      })
    })
    return sent
  }

  it('keeps the history across models and providers, and keys and thoughts with their provider', async () => {
    const sent = serve()
    const catalog = createModelCatalog([main, local])
    let messages: Parameters<ReturnType<typeof createGateway>['compact']>[0]['messages'] = []
    for (const choice of [{ provider: 'main' }, { provider: 'main', model: 'large' }, { provider: 'local' }, { provider: 'main', model: 'small' }]) {
      const { model, provider } = catalog.select(choice)
      const done = await createGateway({ model, provider }).run({ messages: [...messages, { role: 'user', content: '?' }], context: undefined })
      messages = done.messages
    }
    expect(sent.map(({ url, key, model }) => [url, key, model])).toEqual([
      ['https://main.example/v1', 'Bearer key-main', 'small'],
      ['https://main.example/v1', 'Bearer key-main', 'large'],
      ['https://local.example/v1', null, 'chat'],
      ['https://main.example/v1', 'Bearer key-main', 'small'],
    ])
    expect(sent[2].text).toContain('answer 2')
    expect(sent[2].text).not.toContain('thought')
    expect(sent[3].text).toContain('thought 2')
    expect(sent[3].text).not.toContain('thought 3')
  })

  it('lets another provider go on with a suspended turn', async () => {
    const sent = serve({ tool_calls: [{ index: 0, id: 'a', function: { name: 'pick', arguments: '{}' } }] })
    const catalog = createModelCatalog([main, local])
    const pick: ClientTool = { name: 'pick', description: '', effect: 'read', inputSchema: { type: 'object' } }
    const start = (provider: string) => {
      const chosen = catalog.select({ provider })
      return createGateway({ model: chosen.model, provider: chosen.provider, tools: [pick] })
    }
    const paused = await start('main').run({ messages: [{ role: 'user', content: '?' }], context: undefined })
    if (paused.type !== 'suspended') throw new Error('Expected a pause')
    const state = JSON.parse(JSON.stringify(paused.state))
    const done = await start('local').run({ state, decisions: [{ callId: 'a', type: 'result', output: 'blue' }], context: undefined })
    expect(done).toMatchObject({ type: 'done', text: 'answer 2' })
    expect(sent[1]).toMatchObject({ url: 'https://local.example/v1', model: 'chat' })
  })
})
