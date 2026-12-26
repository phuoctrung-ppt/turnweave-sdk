import { describe, expect, it } from 'vitest'
import { ChatCompletionsAdapter, createGateway, type GatewayEvent, type Loop, type Tool } from '@turnweave/gateway'

const { LIVE_URL, LIVE_MODEL, LIVE_KEY } = process.env
if (!LIVE_URL || !LIVE_MODEL) throw new Error('Set LIVE_URL and LIVE_MODEL, and LIVE_KEY if the server needs one')

const inputSchema = {
  type: 'object',
  properties: { id: { type: 'string', description: 'Order number' } },
  required: ['id'],
  additionalProperties: false,
}

describe.concurrent(`loop with ${LIVE_MODEL}`, () => {
  function setup(loop: Loop<undefined> = {}) {
    const orders: Record<string, { status: string; total: number }> = { A7: { status: 'delivered', total: 240 } }
    const tools: Tool<undefined>[] = [
      {
        name: 'get_order',
        description: 'Status and total of an order.',
        effect: 'read',
        inputSchema,
        execute: async ({ id }) => JSON.stringify(orders[String(id)] ?? 'There is no such order'),
      },
      {
        name: 'refund_order',
        description: 'Refunds an order in full.',
        effect: 'write',
        inputSchema,
        execute: async ({ id }) => {
          orders[String(id)].status = 'refunded'
          return 'Refunded'
        },
      },
    ]
    const ai = createGateway({
      model: LIVE_MODEL!,
      provider: new ChatCompletionsAdapter({ endpoint: LIVE_URL!, ...(LIVE_KEY && { apiKey: LIVE_KEY }) }),
      instructions: 'You are the assistant of a shop.',
      tools,
      authorize: () => 'allow',
      loop,
    })
    async function ask(content: string) {
      const events: GatewayEvent[] = []
      for await (const event of ai.stream({ messages: [{ role: 'user', content }], context: undefined })) events.push(event)
      const summary = events.map(event =>
        event.type === 'phase' ? event.phase : event.type === 'held-back' ? `held-back: ${event.issues}` : event.type,
      )
      console.log(content, summary.filter(kind => kind !== 'text-delta' && kind !== 'usage').join(' > '), events.at(-1))
      return events.at(-1) as Extract<GatewayEvent, { type: 'done' }>
    }
    return { orders, ask, ai }
  }

  it('verifies what it looked up', async () => {
    const { text, outcome } = await setup().ask('What is the status of order A7, and how much was it?')
    expect(outcome).toBe('verified')
    expect(text).toMatch(/240/)
  })

  it('changes something, and proves it', async () => {
    const { orders, ask } = setup({ requirements: (_contract, { changed }) => ({ review: changed }) })
    expect(await ask('Hoàn tiền đơn A7 giúp tôi, rồi cho tôi biết trạng thái mới.')).toMatchObject({ outcome: 'verified' })
    expect(orders.A7.status).toBe('refunded')
  })

  it('asks when something is missing, and goes on with the answer', async () => {
    const { orders, ask, ai } = setup()
    const { messages, outcome } = await ask('Please refund my order.')
    expect(outcome).toBe('blocked')
    expect(orders.A7.status).toBe('delivered')
    expect(await ai.run({ messages: [...messages, { role: 'user', content: 'A7' }], context: undefined })).toMatchObject({ outcome: 'verified' })
    expect(orders.A7.status).toBe('refunded')
  })
})
