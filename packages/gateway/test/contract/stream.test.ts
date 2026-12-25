import { describe, expect, it, vi } from 'vitest'
import { createGateway, type ReadTool } from '@turnweave/gateway'
import { ScriptedProvider, call, collect, end, failure, text } from './scripted.ts'

type Principal = { tenant: string }

function lookup(execute: ReadTool<Principal>['execute'] = async ({ code }, { tenant }) => `${tenant}/${code}`): ReadTool<Principal> {
  return {
    name: 'orders_find',
    description: 'Order status',
    effect: 'read',
    execute,
    inputSchema: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'], additionalProperties: false },
  }
}

describe('stream contract', () => {
  it('pairs two interleaved calls with their own results, in the order of the calls', async () => {
    const [a1, a2] = call('a', 'orders_find', '{"code":', '"A1"}')
    const [b1, b2] = call('b', 'orders_find', '{"co', 'de":"B1"}')
    const provider = new ScriptedProvider([
      [a1, b1, b2, a2, end],
      [text('ok'), end],
    ])
    await collect(createGateway({ model: 'm', provider, tools: [lookup()] }).stream('?', { tenant: 't' }))
    expect(provider.requests[1].messages.slice(1)).toMatchObject([
      {
        role: 'assistant',
        toolCalls: [
          { id: 'a', arguments: { code: 'A1' } },
          { id: 'b', arguments: { code: 'B1' } },
        ],
      },
      { role: 'tool', toolCallId: 'a', content: 't/A1' },
      { role: 'tool', toolCallId: 'b', content: 't/B1' },
    ])
  })

  it('hands the provider state of a reply back with it', async () => {
    const providerState = { version: 1 as const, provider: 'p', endpoint: 'e', model: 'm', data: { signature: 'x' }, text: '', toolCalls: [] }
    const provider = new ScriptedProvider([[...call('a', 'orders_find', '{"code":"1"}'), { type: 'end', providerState }], [end]])
    await collect(createGateway({ model: 'm', provider, tools: [lookup()] }).stream('?', { tenant: 't' }))
    expect(provider.requests[1].messages[1]).toMatchObject({ role: 'assistant', providerState })
  })

  it.each([
    ['no end', [...call('a', 'orders_find', '{"code":"1"}')]],
    ['cut at the output cap', [...call('a', 'orders_find', '{"code":"1"}'), { type: 'end' as const, truncated: true }]],
    ['events after the end', [end, text('late')]],
  ])('fails and runs no tool: %s', async (_name, round) => {
    const execute = vi.fn(async () => '')
    const provider = new ScriptedProvider([round])
    const { seen } = await failure(createGateway({ model: 'm', provider, tools: [lookup(execute)] }).stream('?', { tenant: 't' }))
    expect(seen.some(event => event.type === 'done')).toBe(false)
    expect(execute).not.toHaveBeenCalled()
  })

  it('passes on an error of the provider and ends without done', async () => {
    const provider = new ScriptedProvider([
      async function* () {
        yield text('part')
        throw new Error('provider down')
      },
    ])
    const { seen, error } = await failure(createGateway({ model: 'm', provider }).stream('?', undefined))
    expect(error.message).toBe('provider down')
    expect(seen.map(event => event.type)).toEqual(['text-delta'])
  })

  it('closes the provider stream when the caller stops reading', async () => {
    const provider = new ScriptedProvider([[text('a'), text('b'), end]])
    for await (const _ of createGateway({ model: 'm', provider }).stream('?', undefined)) break
    expect(provider.closed).toBe(1)
  })

  it('stops a running tool through its signal and asks the model nothing more', async () => {
    const abort = new AbortController()
    const execute = vi.fn(
      (_input: unknown, _ctx: Principal, signal: AbortSignal) =>
        new Promise<string>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason))
          abort.abort()
        }),
    )
    const provider = new ScriptedProvider([[...call('a', 'orders_find', '{"code":"1"}'), end], [end]])
    const { error } = await failure(createGateway({ model: 'm', provider, tools: [lookup(execute)] }).stream('?', { tenant: 't' }, abort.signal))
    expect(error.name).toBe('AbortError')
    expect(provider.requests).toHaveLength(1)
  })

  it('keeps two tenants apart that use one gateway at the same time', async () => {
    let waiting = 0
    let release!: () => void
    const both = new Promise<void>(resolve => {
      release = resolve
    })
    const tool = lookup(async ({ code }, { tenant }) => {
      if (++waiting === 2) release()
      await both
      return `${tenant}/${code}`
    })
    const provider = {
      stream: vi.fn(async function* (request: { messages: Array<{ role: string; content: string }> }) {
        const last = request.messages.at(-1)!
        if (last.role === 'user') yield* call('a', 'orders_find', '{"code":"DH001"}')
        else yield text(last.content)
        yield end
      }),
    }
    const ai = createGateway({ model: 'm', provider, tools: [tool] })
    const answers = await Promise.all(
      ['A', 'B'].map(async tenant =>
        (await collect(ai.stream('?', { tenant }))).flatMap(event => (event.type === 'text-delta' ? event.text : [])).join(''),
      ),
    )
    expect(answers).toEqual(['A/DH001', 'B/DH001'])
    expect(JSON.stringify(provider.stream.mock.calls.filter(([request]) => request.messages.at(-1)!.content === 'A/DH001'))).not.toContain('B/')
  })
})
