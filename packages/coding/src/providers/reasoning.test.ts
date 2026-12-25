import { afterEach, describe, expect, it, vi } from 'vitest'
import { ProviderError, type ModelEvent, type ModelRequest, type ProviderAdapter } from '../contracts/model.js'
import { ReasoningControl } from './reasoning.js'
import type { ProviderEntry } from './factory.js'

const entry = (over: Partial<ProviderEntry> = {}): ProviderEntry =>
  ({ id: 'gw', type: 'chat-completions', endpoint: 'https://gw.example/v1/chat/completions', model: 'm', apiKey: 'k-secret', ...over })
const request = (model = 'm'): ModelRequest => ({ model, messages: [{ role: 'user', content: 'hi' }], tools: [] })
const refused = (status = 400, message = 'first error') => new ProviderError('unknown', message, false, { status })

/** Records the effort of every request; `reply` decides what each one does. */
function fake(reply: (request: ModelRequest) => ModelEvent[] | Error = () => [{ type: 'end' }]) {
  const sent: (string | undefined)[] = []
  const adapter: ProviderAdapter = {
    async *stream(req) {
      sent.push(req.reasoningEffort)
      const result = reply(req)
      if (result instanceof Error) throw result
      for (const event of result) { if (event instanceof Error) throw event; yield event }
    },
  }
  return { adapter, sent }
}
async function run(adapter: ProviderAdapter, model?: string, signal = new AbortController().signal) {
  const events: ModelEvent[] = []
  for await (const event of adapter.stream(request(model), signal)) events.push(event)
  return events
}
function control(level: ConstructorParameters<typeof ReasoningControl>[0]['level'] = 'medium') {
  const notices: string[] = []
  return { control: new ReasoningControl({ level, notify: message => notices.push(message) }), notices }
}
const catalogue = (models: unknown, init?: ResponseInit) =>
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(typeof models === 'string' ? models : JSON.stringify({ data: models }), init))

afterEach(() => vi.restoreAllMocks())

describe('ReasoningControl levels', () => {
  it.each([['low', 'low'], ['medium', 'medium'], ['high', 'high'], ['max', 'xhigh'], ['xmax', 'max'], ['off', undefined]] as const)(
    '%s is sent as %s', async (level, wire) => {
      const { control: c } = control(level); const { adapter, sent } = fake()
      await run(c.wrap(entry(), adapter))
      expect(sent).toEqual([wire])
    })

  it('a provider setting wins over the default and a session choice wins over both', async () => {
    const { control: c } = control('medium'); const { adapter, sent } = fake()
    const wrapped = c.wrap(entry({ reasoning: 'low' }), adapter)
    await run(wrapped)
    c.setLevel('high')
    await run(wrapped)
    expect(sent).toEqual(['low', 'high'])
  })

  it('never sends a level through a protocol without support', async () => {
    const { control: c } = control(); const { adapter, sent } = fake()
    await run(c.wrap(entry({ type: 'anthropic' }), adapter))
    expect(sent).toEqual([undefined])
    expect(c.status(entry({ type: 'anthropic' }), 'm')).toEqual({ level: 'medium', reason: 'protocol' })
  })
})

describe('ReasoningControl when the server refuses the level', () => {
  it.each([400, 422])('retries once without it on HTTP %i, remembers, and says so once', async status => {
    const { control: c, notices } = control(); const { adapter, sent } = fake(req => req.reasoningEffort ? refused(status) : [{ type: 'end' }])
    const wrapped = c.wrap(entry(), adapter)
    expect(await run(wrapped)).toEqual([{ type: 'end' }])
    await run(wrapped)
    expect(sent).toEqual(['medium', undefined, undefined])
    expect(notices).toEqual(["This model doesn't accept a reasoning level. Using its default."])
    expect(c.status(entry(), 'm')).toEqual({ level: 'medium', reason: 'refused' })
  })

  it('tries again for another model', async () => {
    const { control: c } = control(); const { adapter, sent } = fake(req => req.model === 'm' && req.reasoningEffort ? refused() : [{ type: 'end' }])
    const wrapped = c.wrap(entry(), adapter)
    await run(wrapped); await run(wrapped, 'other')
    expect(sent).toEqual(['medium', undefined, 'medium'])
  })

  it('reports the first error and remembers nothing when both attempts fail', async () => {
    const { control: c, notices } = control()
    const { adapter, sent } = fake(req => refused(400, req.reasoningEffort ? 'first error' : 'second error'))
    const wrapped = c.wrap(entry(), adapter)
    await expect(run(wrapped)).rejects.toThrow('first error')
    await expect(run(wrapped)).rejects.toThrow('first error')
    expect(sent).toEqual(['medium', undefined, 'medium', undefined])
    expect(notices).toEqual([])
  })

  it.each([401, 429, 500, undefined])('does not retry on status %s', async status => {
    const { control: c } = control(); const { adapter, sent } = fake(() => new ProviderError('unknown', 'x', false, { status }))
    await expect(run(c.wrap(entry(), adapter))).rejects.toThrow('x')
    expect(sent).toHaveLength(1)
  })

  it('does not retry once part of the reply was delivered', async () => {
    const { control: c } = control(); const { adapter, sent } = fake(() => [{ type: 'text-delta', text: 'a' }, refused() as never])
    await expect(run(c.wrap(entry(), adapter))).rejects.toThrow('first error')
    expect(sent).toHaveLength(1)
  })

  it('does not retry a cancelled request', async () => {
    const { control: c } = control(); const abort = new AbortController()
    const { adapter, sent } = fake(() => { abort.abort(); return refused() })
    await expect(run(c.wrap(entry(), adapter), 'm', abort.signal)).rejects.toThrow()
    expect(sent).toHaveLength(1)
  })
})

describe('ReasoningControl model list', () => {
  const load = async (c: ReasoningControl, over?: Partial<ProviderEntry>) => c.loadModels(entry(over))

  it('reads the list next to the chat endpoint with the same key and without following redirects', async () => {
    const fetchMock = catalogue([]); const { control: c } = control()
    await load(c); await load(c)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(String(url)).toBe('https://gw.example/v1/models')
    expect(init).toMatchObject({ redirect: 'error', headers: { Authorization: 'Bearer k-secret' } })
  })

  it('never guesses a list address for another endpoint shape or protocol', async () => {
    const fetchMock = catalogue([]); const { control: c } = control()
    await load(c, { endpoint: 'https://gw.example/v1/complete' })
    await load(c, { type: 'openai-responses', endpoint: 'https://gw.example/v1/responses' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('lowers the level to the nearest one the model supports', async () => {
    catalogue([{ id: 'm', capabilities: { reasoning: true, effort_tiers: ['max', 'high', 'low'] } }])
    const { control: c, notices } = control('max'); const { adapter, sent } = fake()
    await load(c)
    const wrapped = c.wrap(entry(), adapter)
    await run(wrapped); await run(wrapped)
    expect(sent).toEqual(['high', 'high'])
    expect(notices).toEqual(["This model doesn't support max reasoning. Using high."])
    expect(c.status(entry(), 'm')).toEqual({ level: 'max', sent: 'high' })
  })

  it.each([
    ['reasoning is not supported', { reasoning: false }],
    ['only higher levels exist', { reasoning: true, effort_tiers: ['high', 'max'] }],
    ['the list of levels is empty', { reasoning: true, effort_tiers: [] }],
    ['only none is left', { reasoning: true, effort_tiers: ['none', 'high'] }],
  ])('sends nothing when %s', async (_name, capabilities) => {
    catalogue([{ id: 'm', capabilities }])
    const { control: c } = control('medium'); const { adapter, sent } = fake()
    await load(c); await run(c.wrap(entry(), adapter))
    expect(sent).toEqual([undefined])
    expect(c.status(entry(), 'm')).toEqual({ level: 'medium', reason: 'unsupported' })
  })

  it.each([
    ['an error status', () => catalogue('', { status: 500 })],
    ['broken JSON', () => catalogue('<html>')],
    ['an unexpected shape', () => catalogue('{"data":[null,{"id":3},{"id":"m","capabilities":"x"}]}')],
    ['a network failure', () => vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('down'))],
  ])('still sends the level after %s', async (_name, mock) => {
    mock(); const { control: c } = control(); const { adapter, sent } = fake()
    await load(c); await run(c.wrap(entry(), adapter))
    expect(sent).toEqual(['medium'])
  })
})

describe('ReasoningControl served model', () => {
  it('says when a gateway starts answering with another model', async () => {
    const served = ['free', 'free', 'paid', 'paid', 'free']; const { control: c, notices } = control()
    const { adapter } = fake(() => [{ type: 'end', servedModel: served.shift() }])
    const wrapped = c.wrap(entry(), adapter)
    for (let i = 0; i < 5; i++) await run(wrapped)
    expect(notices).toEqual(['Answered by paid', 'Answered by free'])
  })
})
