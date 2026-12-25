import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChatCompletionsAdapter, createGateway, type ModelEvent, type ReadTool } from '@turnweave/gateway'
import { ScriptedProvider, call, collect, end, failure, text } from './scripted.ts'

function lookup(execute: ReadTool<unknown>['execute']): ReadTool<unknown> {
  return {
    name: 'orders_find',
    description: 'Order status',
    effect: 'read',
    execute,
    inputSchema: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'], additionalProperties: false },
  }
}

describe('tool errors', () => {
  afterEach(() => vi.unstubAllGlobals())

  it.each<[string, ModelEvent[], RegExp]>([
    ['arguments that are no JSON', call('a', 'orders_find', '{"code":'), /valid JSON/],
    ['a missing argument', call('a', 'orders_find', '{}'), /\$\.code/],
    ['an argument that is not declared', call('a', 'orders_find', '{"code":"1","tenant":"B"}'), /\$\.tenant/],
    ['a tool that does not exist', call('a', 'run_command', '{}'), /run_command.*does not exist/],
  ])('tells the model about %s, which then corrects itself', async (_name, wrong, told) => {
    const execute = vi.fn(async () => 'found')
    const provider = new ScriptedProvider([
      [...wrong, end],
      [...call('b', 'orders_find', '{"code":"1"}'), end],
      [text('ok'), end],
    ])
    const events = await collect(createGateway({ model: 'm', provider, tools: [lookup(execute)] }).stream('?', undefined))
    expect(provider.requests[1].messages.at(-1)).toMatchObject({
      role: 'tool',
      toolCallId: 'a',
      toolSuccess: false,
      content: expect.stringMatching(told),
    })
    expect(execute).toHaveBeenCalledTimes(1)
    expect(events.filter(event => event.type === 'tool-result')).toMatchObject([
      { id: 'a', ok: false },
      { id: 'b', ok: true },
    ])
    expect(events.at(-1)?.type).toBe('done')
  })

  it('runs the sound calls of a reply that also holds a wrong one', async () => {
    const provider = new ScriptedProvider([[...call('a', 'orders_find', '{}'), ...call('b', 'orders_find', '{"code":"1"}'), end], [end]])
    await collect(createGateway({ model: 'm', provider, tools: [lookup(async () => 'found')] }).stream('?', undefined))
    expect(provider.requests[1].messages.slice(2)).toMatchObject([
      { toolCallId: 'a', toolSuccess: false },
      { toolCallId: 'b', content: 'found' },
    ])
  })

  it('tells the host why a tool failed, and the model and the events only that it did', async () => {
    const secret = new Error('connect postgres://admin:hunter2@db')
    const onToolError = vi.fn()
    const provider = new ScriptedProvider([
      [...call('a', 'orders_find', '{"code":"1"}'), end],
      [text('Sorry'), end],
    ])
    const events = await collect(
      createGateway({
        model: 'm',
        provider,
        onToolError,
        tools: [
          lookup(async () => {
            throw secret
          }),
        ],
      }).stream('?', { user: 'u' }),
    )
    expect(onToolError).toHaveBeenCalledExactlyOnceWith(secret, { id: 'a', name: 'orders_find', arguments: { code: '1' } }, { user: 'u' })
    expect(JSON.stringify([provider.requests, events])).not.toMatch(/hunter2|postgres/)
    expect(events.at(-1)).toMatchObject({ type: 'done', text: 'Sorry' })
  })

  it('treats a result that is no text as a failure of the tool', async () => {
    const onToolError = vi.fn()
    const provider = new ScriptedProvider([[...call('a', 'orders_find', '{"code":"1"}'), end], [end]])
    await collect(createGateway({ model: 'm', provider, onToolError, tools: [lookup(async () => ({ rows: 1 }) as never)] }).stream('?', undefined))
    expect(onToolError.mock.calls[0][0]).toBeInstanceOf(TypeError)
    expect(provider.requests[1].messages.at(-1)).toMatchObject({ toolSuccess: false })
  })

  it('goes on after a tool that gave up by a timeout of its own', async () => {
    const provider = new ScriptedProvider([
      [...call('a', 'orders_find', '{"code":"1"}'), end],
      [text('Later'), end],
    ])
    const tool = lookup(async () => {
      throw new DOMException('timed out', 'AbortError')
    })
    expect((await collect(createGateway({ model: 'm', provider, tools: [tool] }).stream('?', undefined))).at(-1)?.type).toBe('done')
  })

  it('still ends when the model never gets a call right', async () => {
    const provider = new ScriptedProvider(['a', 'b', 'c'].map(id => [...call(id, 'orders_find', '{}'), end]))
    const { error } = await failure(createGateway({ model: 'm', provider, maxRounds: 3, tools: [lookup(async () => '')] }).stream('?', undefined))
    expect(error.message).toMatch(/round limit/i)
  })

  it('lets the model repair broken JSON that came through the Chat Completions adapter', async () => {
    const sse = (delta: object, finish_reason: string) =>
      new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\ndata: [DONE]\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      })
    const fetched = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        sse({ tool_calls: [{ index: 0, id: 'a', type: 'function', function: { name: 'orders_find', arguments: '{"code":' } }] }, 'tool_calls'),
      )
      .mockResolvedValueOnce(sse({ content: 'Which order?' }, 'stop'))
    vi.stubGlobal('fetch', fetched)
    const provider = new ChatCompletionsAdapter({ endpoint: 'https://model.example/v1/chat/completions' })
    const result = await createGateway({ model: 'm', provider, tools: [lookup(async () => '')] }).run({
      messages: [{ role: 'user', content: '?' }],
      context: undefined,
    })
    expect(result.text).toBe('Which order?')
    expect(JSON.parse(fetched.mock.calls[1][1]!.body as string).messages.at(-1)).toMatchObject({
      role: 'tool',
      tool_call_id: 'a',
      content: expect.stringMatching(/valid JSON/),
    })
  })
})

it('tells the model to answer instead of calling a broken tool again', async () => {
  const provider = new ScriptedProvider([
    [...call('a', 'broken', '{}'), end],
    [text('Sorry'), end],
  ])
  const tool = {
    name: 'broken',
    description: '',
    effect: 'read' as const,
    inputSchema: { type: 'object' },
    execute: async () => {
      throw new Error('down')
    },
  }
  await collect(createGateway({ model: 'm', provider, tools: [tool] }).stream('?', undefined))
  expect(provider.requests[1].messages.at(-1)!.content).toMatch(/do not repeat the call/i)
})
