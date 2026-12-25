import { createGateway } from '@turnweave/gateway'

// Offline fixture simulates a provider. Only the host knows the authenticated tenant.
const orders = new Map([['store_a/DH001', 'Đang xử lý']])
const provider = {
  async *stream({ messages }) {
    const last = messages.at(-1)
    if (last.role === 'user') {
      yield { type: 'tool-call-delta', id: 'c1', name: 'orders_find', argumentsDelta: '{"code":"DH001"}' }
    } else {
      yield { type: 'text-delta', text: 'DH001 · ' }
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
      description: 'Tra trạng thái đơn',
      inputSchema: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'], additionalProperties: false },
      async execute({ code }, principal) {
        return orders.get(principal.tenant + '/' + code) ?? 'Không tìm thấy'
      },
    },
  ],
})
for await (const event of gateway.stream('Đơn DH001 thế nào?', { tenant: 'store_a' })) {
  if (event.type === 'text-delta') process.stdout.write(event.text)
  if (event.type === 'done') process.stdout.write('\n')
}
