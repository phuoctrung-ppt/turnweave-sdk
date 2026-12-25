import { describe, expect, it, vi } from 'vitest'
import { createGateway, type GatewayOptions, type ReadTool, type Verdict } from '@turnweave/gateway'
import { ScriptedProvider, call, collect, end, text } from './scripted.ts'

type Principal = { tenant: string }
const context = { tenant: 'A' }

function setup(options: Partial<GatewayOptions<Principal>> = {}, execute: ReadTool<Principal>['execute'] = async ({ code }) => `status of ${code}`) {
  const run = vi.fn(execute)
  const tool: ReadTool<Principal> = {
    name: 'orders_find',
    description: 'Order status',
    effect: 'read',
    execute: run,
    inputSchema: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'], additionalProperties: false },
  }
  const provider = new ScriptedProvider([
    [...call('a', 'orders_find', '{"code":"A1"}'), end],
    [text('ok'), end],
  ])
  const onToolError = vi.fn()
  const ai = createGateway<Principal>({ model: 'm', provider, tools: [tool], onToolError, ...options })
  return { run, onToolError, provider, events: () => collect(ai.stream('?', context)), told: () => provider.requests[1].messages.at(-1)! }
}

describe('authorize', () => {
  const writes = { overrides: { orders_find: { effect: 'write' as const } } }

  it('decides on a tool that writes, and can wait for the user', async () => {
    let answer!: (verdict: Verdict) => void
    const { run, events } = setup({
      ...writes,
      authorize: (_call, { effect }) =>
        effect === 'write'
          ? new Promise(resolve => {
              answer = resolve
            })
          : 'allow',
    })
    const all = events()
    await vi.waitFor(() => expect(answer).toBeDefined())
    expect(run).not.toHaveBeenCalled()
    answer('allow')
    expect((await all).at(-1)?.type).toBe('done')
    expect(run).toHaveBeenCalledOnce()
  })

  it('never runs the tool when the turn is cancelled during the wait, whatever the answer is later', async () => {
    let answer!: (verdict: Verdict) => void
    const stop = new AbortController()
    const run = vi.fn(async () => 'written')
    const ai = createGateway<undefined>({
      model: 'm',
      provider: new ScriptedProvider([[...call('a', 'save', '{}'), end]]),
      tools: [{ name: 'save', description: '', effect: 'write', inputSchema: { type: 'object' }, execute: run }],
      authorize: () =>
        new Promise(resolve => {
          answer = resolve
        }),
    })
    const all = collect(ai.stream('?', undefined, stop.signal))
    await vi.waitFor(() => expect(answer).toBeDefined())
    stop.abort()
    await expect(all).rejects.toThrow()
    answer('allow')
    await new Promise(resolve => setTimeout(resolve, 5))
    expect(run).not.toHaveBeenCalled()
  })

  it('gets the call, the tool and the context, and lets the call run', async () => {
    const authorize = vi.fn(() => 'allow' as const)
    const { run, events } = setup({ authorize })
    await events()
    expect(authorize).toHaveBeenCalledExactlyOnceWith(
      { id: 'a', name: 'orders_find', arguments: { code: 'A1' } },
      expect.objectContaining({ name: 'orders_find', effect: 'read' }),
      context,
      expect.any(AbortSignal),
    )
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('does not run a call that is denied, and tells the model', async () => {
    const { run, events, told, onToolError } = setup({ authorize: async () => ({ deny: 'Only your own orders.' }) })
    expect(await events()).toContainEqual({ type: 'tool-result', id: 'a', name: 'orders_find', ok: false })
    expect(told()).toMatchObject({ toolSuccess: false, content: expect.stringMatching(/not executed.*Only your own orders\./) })
    expect(run).not.toHaveBeenCalled()
    expect(onToolError).not.toHaveBeenCalled()
  })

  it.each<[string, () => never]>([
    [
      'throws',
      () => {
        throw new Error('no database at 10.0.0.1')
      },
    ],
    ['gives no answer', () => undefined as never],
    ['answers true', () => true as never],
    ['denies without a reason', () => ({}) as never],
  ])('refuses the call when it %s', async (_name, authorize) => {
    const { run, events, told, onToolError } = setup({ authorize })
    expect((await events()).at(-1)?.type).toBe('done')
    expect(run).not.toHaveBeenCalled()
    expect(onToolError).toHaveBeenCalledOnce()
    expect(told().content).not.toContain('10.0.0.1')
  })

  it('is not asked about a call that is wrong anyway', async () => {
    const authorize = vi.fn(() => 'allow' as const)
    const provider = new ScriptedProvider([[...call('a', 'orders_find', '{}'), ...call('b', 'other', '{}'), end], [end]])
    await setup({ authorize, provider }).events()
    expect(authorize).not.toHaveBeenCalled()
  })
})

describe('beforeTool', () => {
  it('changes the arguments that run, and leaves the call of the model in the history', async () => {
    const { run, events, provider } = setup({ beforeTool: async () => ({ arguments: { code: 'A2' } }) })
    await events()
    expect(run.mock.calls[0][0]).toEqual({ code: 'A2' })
    expect(provider.requests[1].messages.at(-2)).toMatchObject({ toolCalls: [{ arguments: { code: 'A1' } }] })
  })

  it('cannot get round authorize, which sees the changed arguments', async () => {
    const { run, events } = setup({
      beforeTool: async () => ({ arguments: { code: 'B1' } }),
      authorize: ({ arguments: { code } }) => (String(code).startsWith('A') ? 'allow' : { deny: 'no' }),
    })
    await events()
    expect(run).not.toHaveBeenCalled()
  })

  it('changes nothing by writing to the call it was given, and neither does authorize', async () => {
    const write = (given: { arguments: Record<string, unknown> }) => {
      given.arguments.code = 'B1'
    }
    const { run, events } = setup({
      beforeTool: async given => write(given),
      authorize: given => {
        write(given)
        return 'allow'
      },
    })
    await events()
    expect(run.mock.calls[0][0]).toEqual({ code: 'A1' })
  })

  it('may not hand over arguments that the schema refuses', async () => {
    const { run, events, onToolError } = setup({ beforeTool: async () => ({ arguments: { code: 1 } }) })
    await events()
    expect(run).not.toHaveBeenCalled()
    expect(onToolError.mock.calls[0][0]).toBeInstanceOf(TypeError)
  })

  it('answers in place of the tool', async () => {
    const { run, events, told } = setup({ beforeTool: async () => ({ output: 'cached' }) })
    expect(await events()).toContainEqual({ type: 'tool-result', id: 'a', name: 'orders_find', ok: true })
    expect(told().content).toBe('cached')
    expect(run).not.toHaveBeenCalled()
  })

  it('gives no answer of its own to someone who may not make the call', async () => {
    const { events, told } = setup({ beforeTool: async () => ({ output: 'cached secret' }), authorize: () => ({ deny: 'no' }) })
    await events()
    expect(told().content).not.toContain('secret')
  })

  it('keeps the tool from running when it throws', async () => {
    const { run, events, onToolError } = setup({
      beforeTool: async () => {
        throw new Error('x')
      },
    })
    expect((await events()).at(-1)?.type).toBe('done')
    expect(run).not.toHaveBeenCalled()
    expect(onToolError).toHaveBeenCalledOnce()
  })
})

describe('results', () => {
  it('sends data to the host and only the content to the model', async () => {
    const { events, provider } = setup({}, async () => ({ content: '1 order', data: { rows: ['private'] } }))
    const seen = await events()
    expect(seen).toContainEqual({ type: 'tool-result', id: 'a', name: 'orders_find', ok: true, data: { rows: ['private'] } })
    expect(JSON.stringify([provider.requests, seen.at(-1)])).not.toContain('private')
  })

  it('lets a tool report a failure in its own words', async () => {
    const { events, told, onToolError } = setup({}, async () => ({ content: 'No such order. Ask for the code again.', isError: true }))
    expect(await events()).toContainEqual({ type: 'tool-result', id: 'a', name: 'orders_find', ok: false })
    expect(told()).toMatchObject({ toolSuccess: false, content: 'No such order. Ask for the code again.' })
    expect(onToolError).not.toHaveBeenCalled()
  })

  it('lets afterTool rewrite what the tool or beforeTool returned', async () => {
    const afterTool = vi.fn(async (_call: unknown, output: { content: string }) => output.content.replace(/\d+/, '***'))
    const plain = setup({ afterTool }, async () => 'card 4111')
    await plain.events()
    expect(plain.told().content).toBe('card ***')
    const cached = setup({ afterTool, beforeTool: async () => ({ output: 'card 5222' }) })
    await cached.events()
    expect(cached.told().content).toBe('card ***')
    expect(afterTool.mock.calls[0]).toEqual([
      { id: 'a', name: 'orders_find', arguments: { code: 'A1' } },
      { content: 'card 4111' },
      context,
      expect.any(AbortSignal),
    ])
  })

  it('never sends a result on that afterTool failed to rewrite', async () => {
    const { events, provider, onToolError } = setup(
      {
        afterTool: async () => {
          throw new Error('x')
        },
      },
      async () => ({ content: 'card 4111', data: 'card 4111' }),
    )
    expect(JSON.stringify([await events(), provider.requests])).not.toContain('4111')
    expect(onToolError).toHaveBeenCalledOnce()
  })
})

it('stops when the turn is cancelled inside a hook', async () => {
  const abort = new AbortController()
  const execute = vi.fn(async () => '')
  const provider = new ScriptedProvider([[...call('a', 't', '{}'), end], [end]])
  const ai = createGateway({
    model: 'm',
    provider,
    tools: [{ name: 't', description: '', effect: 'read', inputSchema: { type: 'object' }, execute }],
    authorize: () => {
      abort.abort()
      return 'allow'
    },
  })
  await expect(collect(ai.stream('?', undefined, abort.signal))).rejects.toThrow()
  expect(execute).not.toHaveBeenCalled()
})
