import { createGateway } from '@turnweave/gateway'

// Offline fixture simulates a provider. Only the host knows the authenticated tenant.
const orders = new Map([['store_a/ORD001', 'Processing']])
const provider = {
  async *stream({ messages }) {
    const last = messages.at(-1)
    if (last.role === 'user') {
      yield { type: 'tool-call-delta', id: 'c1', name: 'orders_find', argumentsDelta: '{"code":"ORD001"}' }
    } else {
      yield { type: 'text-delta', text: 'ORD001 · ' }
      yield { type: 'text-delta', text: last.content }
    }
    yield { type: 'end' }
  },
}
const gateway = createGateway({
  provider,
  model: 'fixture',
  tools: [
    {
      name: 'orders_find',
      effect: 'read',
      description: 'Look up the status of an order',
      inputSchema: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'], additionalProperties: false },
      async execute({ code }, principal) {
        return orders.get(principal.tenant + '/' + code) ?? 'Not found'
      },
    },
  ],
})
for await (const event of gateway.stream('What is the status of order ORD001?', { tenant: 'store_a' })) {
  if (event.type === 'text-delta') process.stdout.write(event.text)
  if (event.type === 'done') process.stdout.write('\n')
}
