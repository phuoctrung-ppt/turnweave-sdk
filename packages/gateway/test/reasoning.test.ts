import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChatCompletionsAdapter, createGateway, type ModelMessage, type ReadTool } from '@turnweave/gateway'

type Sent = { messages: Array<{ role: string; content: string; reasoning_content?: string; tool_calls?: unknown[] }>; tools?: unknown[] }
type Delta = Record<string, unknown>

const endpoint = 'https://thinking.example/chat/completions'
const sent: Sent[] = []
let replies: Delta[][] = []

/** Behaves like DeepSeek while it thinks: with tools, every earlier answer must come back with its thoughts. */
async function thinkingServer(_url: unknown, init?: RequestInit): Promise<Response> {
  const body = JSON.parse(init!.body as string) as Sent
  sent.push(body)
  if (body.tools && body.messages.some(message => message.role === 'assistant' && message.reasoning_content === undefined)) {
    return Response.json({ error: { message: 'reasoning_content must be passed back' } }, { status: 400 })
  }
  const chunks = [
    ...replies.shift()!.map(delta => ({ choices: [{ index: 0, delta, finish_reason: null }] })),
    { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
  ]
  return new Response([...chunks.map(chunk => JSON.stringify(chunk)), '[DONE]'].map(data => `data: ${data}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  })
}

const tool: ReadTool<undefined> = { name: 'find', description: '', effect: 'read', inputSchema: { type: 'object' }, execute: async () => 'found' }
const calls = (args = '{}') => ({ tool_calls: [{ index: 0, id: 'a', function: { name: 'find', arguments: args } }] })
const gateway = (to = endpoint, model = 'm') => createGateway({ model, provider: new ChatCompletionsAdapter({ endpoint: to }), tools: [tool] })
const ask = (messages: ModelMessage[], content = '?'): { messages: ModelMessage[]; context: undefined } => ({
  messages: [...JSON.parse(JSON.stringify(messages)), { role: 'user', content }],
  context: undefined,
})

describe('a model that thinks before it answers', () => {
  beforeEach(() => {
    sent.length = 0
    vi.stubGlobal('fetch', thinkingServer)
  })
  afterEach(() => vi.unstubAllGlobals())

  it('gets its thoughts back after a tool call and in later turns, also from a saved history', async () => {
    replies = [
      [{ reasoning_content: 'I should ' }, { reasoning_content: 'look.', content: null }, calls()],
      [{ reasoning_content: 'Done.' }, { content: 'Here.' }],
      [{ content: 'Bye.' }],
    ]
    const first = await gateway().run(ask([]))
    expect(first.text).toBe('Here.')
    await gateway().run(ask(first.messages))
    expect(sent[2].messages.map(message => message.reasoning_content)).toEqual([undefined, 'I should look.', undefined, 'Done.', undefined])
  })

  it('never shows the thoughts in the stream of text', async () => {
    replies = [[{ reasoning_content: 'secret' }, { content: 'Hi' }]]
    const text: string[] = []
    for await (const event of gateway().stream(ask([]))) if (event.type === 'text-delta') text.push(event.text)
    expect(text).toEqual(['Hi'])
  })

  it('gets them back after a call with broken arguments', async () => {
    replies = [[{ reasoning_content: 'x' }, calls('{"a":')], [{ content: 'ok' }]]
    expect((await gateway().run(ask([]))).text).toBe('ok')
  })

  it('may be replaced by another model of the same service', async () => {
    replies = [[{ reasoning_content: 'x' }, { content: 'one' }], [{ content: 'two' }]]
    const { messages } = await gateway().run(ask([]))
    expect((await gateway(endpoint, 'other').run(ask(messages))).text).toBe('two')
  })

  it('does not have its thoughts sent to another service', async () => {
    replies = [[{ reasoning_content: 'x' }, { content: 'one' }], [{ content: 'two' }]]
    const { messages } = await gateway().run(ask([]))
    await gateway('https://other.example/v1')
      .run(ask(messages))
      .catch(() => {})
    expect(sent).toHaveLength(2)
    expect(JSON.stringify(sent[1])).not.toContain('reasoning_content')
  })

  it('leaves messages without thoughts as they were', async () => {
    replies = [[{ content: 'one' }]]
    expect((await gateway().run(ask([]))).messages.at(-1)).toEqual({ role: 'assistant', content: 'one' })
  })

  it('still refuses the state of another kind of adapter', async () => {
    const state = { version: 1 as const, provider: 'elsewhere', endpoint, model: 'm', data: {}, text: 'one', toolCalls: [] }
    await expect(gateway().run(ask([{ role: 'assistant', content: 'one', providerState: state }]))).rejects.toMatchObject({
      code: 'incompatible_history',
    })
  })
})
