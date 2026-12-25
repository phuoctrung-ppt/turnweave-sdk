import { expect, it, vi } from 'vitest'
import { createGateway, type ModelEvent, type ModelRequest, type ReadTool } from '@turnweave/gateway'

type Principal = { tenant: string }
const lookup: ReadTool<Principal> = {
  name: 'orders_find',
  description: 'Order status',
  effect: 'read',
  inputSchema: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'], additionalProperties: false },
  async execute(args, ctx) {
    return ctx.tenant + '/' + args.code
  },
}

function gateway(events: ModelEvent[], tools = [lookup], maxRounds = 3) {
  return createGateway({
    model: 'fixture',
    tools,
    maxRounds,
    provider: {
      async *stream(req: ModelRequest) {
        const message = req.messages.at(-1)!
        if (message.role === 'tool') {
          expect(message.toolCallId).toBe('a')
          yield { type: 'text-delta', text: message.content }
          yield { type: 'end' }
        } else yield* events
      },
    },
  })
}
const call: ModelEvent = { type: 'tool-call-delta', id: 'a', name: 'orders_find', argumentsDelta: '{"code":' }
const rest: ModelEvent = { type: 'tool-call-delta', id: 'a', argumentsDelta: '"DH001"}' }
const end: ModelEvent = { type: 'end' }
const collect = async <T>(iterator: AsyncIterable<T>) => {
  const out = []
  for await (const event of iterator) out.push(event)
  return out
}

it('assembles fragmented calls and keeps concurrent runs separate', async () => {
  const ai = gateway([call, rest, end])
  await Promise.all(
    ['A', 'B'].map(async tenant => {
      const result = await collect(ai.stream('status?', { tenant }))
      expect(result.map(x => x.type)).toEqual(['tool-call', 'tool-result', 'text-delta', 'done'])
      expect(result[2]).toEqual({ type: 'text-delta', text: tenant + '/DH001', round: 2 })
    }),
  )
})

it('never treats prose as a call', async () => {
  const text = '{"name":"orders_find","arguments":{"code":"x"}}'
  expect(await collect(gateway([{ type: 'text-delta', text }, end], []).stream('', { tenant: 'A' }))).toMatchObject([
    { type: 'text-delta', text },
    { type: 'done', text },
  ])
})

it('rejects truncation and a missing end before dispatch', async () => {
  const execute = vi.fn(lookup.execute)
  const bad: ModelEvent[][] = [
    [call, rest],
    [call, rest, { type: 'end', truncated: true }],
  ]
  for (const events of bad) {
    await expect(collect(gateway(events, [{ ...lookup, execute }]).stream('', { tenant: 'A' }))).rejects.toThrow()
  }
  expect(execute).not.toHaveBeenCalled()
})

it('rejects duplicates and write tools at registration', () => {
  expect(() => gateway([], [lookup, lookup])).toThrow()
  expect(() => gateway([], [{ ...lookup, effect: 'write' as 'read' }])).toThrow()
})

it('stops before execution on cancellation or exhausted rounds', async () => {
  const execute = vi.fn(lookup.execute)
  const ai = gateway([call, rest, end], [{ ...lookup, execute }])
  const abort = new AbortController()
  const iterator = ai.stream('', { tenant: 'A' }, abort.signal)
  expect((await iterator.next()).value.type).toBe('tool-call')
  abort.abort()
  await expect(iterator.next()).rejects.toThrow()
  await expect(collect(gateway([call, rest, end], [{ ...lookup, execute }], 1).stream('', { tenant: 'A' }))).rejects.toThrow()
  expect(execute).not.toHaveBeenCalled()
})

it('streams immediately and never forwards host identity or callback to the provider', async () => {
  let released = false
  const ai = createGateway({
    model: 'fake',
    tools: [lookup],
    provider: {
      async *stream(request: ModelRequest) {
        expect(JSON.stringify(request)).not.toContain('private_tenant')
        expect(request.tools[0]).not.toHaveProperty('execute')
        yield { type: 'text-delta', text: 'early' }
        expect(released).toBe(true)
        yield { type: 'usage', usage: { outputTokens: 1 } }
        yield { type: 'end' }
      },
    },
  })
  const run = ai.stream('hello', { tenant: 'private_tenant' })
  expect((await run.next()).value).toEqual({ type: 'text-delta', text: 'early', round: 1 })
  released = true
  expect((await collect(run)).map(e => e.type)).toEqual(['usage', 'done'])
})
