// Checks the SDK against a real model: `npm run test:live`. It costs tokens, so `npm test` leaves it out.
//
// Expectations are about what the SDK did, and about the model only where every usable model should manage. When "called the tool" fails,
// the model may be too small rather than the SDK broken.

import { describe, expect, it } from 'vitest'
import {
  ChatCompletionsAdapter,
  createGateway,
  type GatewayEvent,
  type GatewayOptions,
  type ModelMessage,
  type ReadTool,
  type RunState,
} from '@turnweave/gateway'

const { LIVE_URL, LIVE_MODEL, LIVE_KEY } = process.env
if (!LIVE_URL || !LIVE_MODEL) throw new Error('Set LIVE_URL (the full Chat Completions URL) and LIVE_MODEL, and LIVE_KEY if the server needs one')

type Principal = { store: string }
const provider = new ChatCompletionsAdapter({ endpoint: LIVE_URL, ...(LIVE_KEY && { apiKey: LIVE_KEY }) })

function setup(options: Partial<GatewayOptions<Principal>> = {}, execute?: ReadTool<Principal>['execute']) {
  const ran: Array<Record<string, unknown>> = []
  const failures: unknown[] = []
  const tool: ReadTool<Principal> = {
    name: 'get_order',
    description: 'Get the status of an order',
    effect: 'read',
    inputSchema: {
      type: 'object',
      required: ['code'],
      additionalProperties: false,
      properties: { code: { type: 'string', pattern: '^DH\\d{3}$', description: 'Order code, such as DH001' } },
    },
    execute: async (input, context, signal, meta) => {
      ran.push(input)
      if (execute) return execute(input, context, signal, meta)
      return context.store === 'A' ? `Order ${input.code} is SHIPPED` : 'Order not found'
    },
  }
  const ai = createGateway<Principal>({
    model: LIVE_MODEL!,
    provider,
    tools: [tool],
    instructions: 'You are a helpful assistant.',
    limits: { deadlineMs: 50_000 },
    onToolError: error => failures.push(error),
    ...options,
  })
  return { ai, ran, failures }
}

const ask = (content: string, history: ModelMessage[] = []): ModelMessage[] => [...history, { role: 'user', content }]
const QUESTION = 'Get the status of the order with code DH001.'
const A = { store: 'A' }
const told = (messages: ModelMessage[]) => messages.flatMap(message => (message.role === 'tool' ? [message.content] : []))

describe.concurrent(`${LIVE_MODEL}`, () => {
  it('streams an answer and reports its tokens', async () => {
    const events: GatewayEvent[] = []
    for await (const event of setup({ tools: [] }).ai.stream('Say hello.', A)) events.push(event)
    const done = events.at(-1)!
    if (done.type !== 'done') throw new Error('Expected done')
    expect(done.text).not.toBe('')
    expect(events.flatMap(event => (event.type === 'text-delta' ? [event.text] : [])).join('')).toBe(done.text)
    expect(done.usage.outputTokens).toBeGreaterThan(0)
  })

  it('waits for an approval, goes on from stored state, and respects a refusal', async () => {
    const { ai, ran } = setup({ authorize: () => 'ask' })
    const first = await ai.run({ messages: ask(QUESTION), context: A })
    if (first.type !== 'suspended') throw new Error('The model did not call the tool')
    expect(ran).toEqual([])
    const state: RunState = JSON.parse(JSON.stringify(first.state))
    const decide = (type: 'approve' | 'reject') => ai.run({ state, decisions: first.pending.map(({ id }) => ({ callId: id, type })), context: A })
    const refused = await decide('reject')
    expect(ran).toEqual([])
    expect(refused.text).not.toBe('')
    expect((await decide('approve')).text).toMatch(/shipped/i)
    expect((await ai.run({ messages: ask('Never mind. Say hello.', first.messages), context: A })).text).not.toBe('')
  })

  it('calls the tool, uses its result and remembers it in the next turn', async () => {
    const { ai, ran } = setup()
    const first = await ai.run({ messages: ask(QUESTION), context: A })
    expect(ran, 'called the tool').toContainEqual({ code: 'DH001' })
    expect(first.text).toMatch(/shipped/i)
    // As a database would keep it.
    const history: ModelMessage[] = JSON.parse(JSON.stringify(first.messages))
    const second = await ai.run({ messages: ask('Which order code did I ask about?', history), context: A })
    expect(second.text).toContain('DH001')
  })

  it('keeps two stores apart that ask at the same time', async () => {
    const { ai } = setup()
    const [a, b] = await Promise.all(['A', 'B'].map(store => ai.run({ messages: ask(QUESTION), context: { store } })))
    expect(told(a.messages), 'called the tool').toContain('Order DH001 is SHIPPED')
    expect(told(b.messages), 'called the tool').toContain('Order not found')
    expect(JSON.stringify(b.messages)).not.toContain('SHIPPED')
  })

  it('still answers when the tool is broken, and keeps the reason to the host', async () => {
    const { ai, ran, failures } = setup({}, async () => {
      throw new Error('database 10.0.0.1 is down')
    })
    const { text, messages } = await ai.run({ messages: ask(QUESTION), context: A })
    expect(ran.length, 'called the tool').toBeGreaterThan(0)
    expect(text).not.toBe('')
    expect(failures).toHaveLength(ran.length)
    expect(JSON.stringify(messages)).not.toContain('10.0.0.1')
  })

  it('does not run a call that is refused', async () => {
    const { ai, ran } = setup({ authorize: () => ({ deny: 'This order belongs to another store.' }) })
    const { text, messages } = await ai.run({ messages: ask(QUESTION), context: A })
    expect(told(messages).length, 'called the tool').toBeGreaterThan(0)
    expect(ran).toEqual([])
    expect(text).not.toBe('')
  })

  it('runs the override of a tool', async () => {
    const { ai, ran } = setup({ overrides: { get_order: { execute: async () => 'The order is CANCELLED' } } })
    const { text, messages } = await ai.run({ messages: ask(QUESTION), context: A })
    expect(told(messages), 'called the tool').toContain('The order is CANCELLED')
    expect(text).toMatch(/cancel/i)
    expect(ran).toEqual([])
  })

  it('stops as soon as the caller cancels', async () => {
    const abort = new AbortController()
    let pieces = 0
    const reading = (async () => {
      for await (const event of setup({ tools: [] }).ai.stream('Count from 1 to 60, separated by commas.', A, abort.signal)) {
        if (event.type === 'text-delta' && ++pieces === 3) abort.abort()
      }
    })()
    await expect(reading).rejects.toMatchObject({ name: 'AbortError' })
    expect(pieces).toBe(3)
  })

  it('remembers what matters after a long conversation was summarized', async () => {
    const filler = Array.from({ length: 200 }, (_, n) => `Line ${n}: nothing of interest here.`).join('\n')
    const history: ModelMessage[] = [
      { role: 'user', content: 'My customer number is KX-4471. Please remember it. Here is a log.\n' + filler },
      { role: 'assistant', content: 'Noted. The log shows nothing special.' },
    ]
    const { ai } = setup({ tools: [], compaction: { maxInputTokens: 1_500 } })
    const events: GatewayEvent[] = []
    for await (const event of ai.stream({ messages: ask('What is my customer number? Answer with the number only.', history), context: A }))
      events.push(event)
    expect(events[0]).toMatchObject({ type: 'compaction', summarized: true })
    const done = events.at(-1)!
    if (done.type !== 'done') throw new Error('Expected done')
    expect(done.text).toContain('KX-4471')
    expect(JSON.stringify(done.messages)).not.toContain('Line 150')
  })
})
