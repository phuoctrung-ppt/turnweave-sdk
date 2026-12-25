import { describe, expect, it } from 'vitest'
import { createGateway, type ModelEvent, type ModelMessage, type ReadTool } from '@turnweave/gateway'
import { ScriptedProvider, call, collect, end, failure, text } from './scripted.ts'

const echo: ReadTool<unknown> = {
  name: 'echo',
  description: 'Echo',
  effect: 'read',
  inputSchema: { type: 'object' },
  async execute() {
    return 'found'
  },
}
const usage = (inputTokens?: number, outputTokens?: number): ModelEvent => ({
  type: 'usage',
  usage: { ...(inputTokens !== undefined && { inputTokens }), ...(outputTokens !== undefined && { outputTokens }) },
})
const user = (content: string): ModelMessage => ({ role: 'user', content })

describe('conversation', () => {
  it('returns a history that the next turn accepts as it is', async () => {
    const provider = new ScriptedProvider([
      [text('Let me look. '), ...call('a', 'echo', '{}'), end],
      [text('It is '), text('here.'), end],
      [text('Bye'), end],
    ])
    const ai = createGateway({ model: 'm', provider, tools: [echo], instructions: 'Be brief.' })
    const first = await ai.run({ messages: [user('Where?')], context: undefined })
    expect(first.text).toBe('It is here.')
    expect(first.messages.map(message => message.role)).toEqual(['user', 'assistant', 'tool', 'assistant'])
    // As a host does that saves it.
    const saved = JSON.parse(JSON.stringify(first.messages))
    const second = await ai.run({ messages: [...saved, user('Thanks')], context: undefined })
    expect(provider.requests[2].messages).toEqual([{ role: 'system', content: 'Be brief.' }, ...saved, user('Thanks')])
    expect(second.text).toBe('Bye')
  })

  it('keeps instructions out of the history and can build them from the context', async () => {
    const provider = new ScriptedProvider([[text('ok'), end]])
    const ai = createGateway<{ shop: string }>({ model: 'm', provider, instructions: async ({ shop }) => `You work for ${shop}.` })
    const { messages } = await ai.run({ messages: [user('hi')], context: { shop: 'A' } })
    expect(provider.requests[0].messages[0]).toEqual({ role: 'system', content: 'You work for A.' })
    expect(messages).toEqual([user('hi'), { role: 'assistant', content: 'ok' }])
  })

  it('leaves the messages of the host alone and does not follow later changes to them', async () => {
    const given = [user('first')]
    const provider = new ScriptedProvider([
      async function* () {
        given[0].content = 'changed'
        given.push(user('more'))
        yield* call('a', 'echo', '{}')
        yield end
      },
      [text('ok'), end],
    ])
    const { messages } = await createGateway({ model: 'm', provider, tools: [echo] }).run({ messages: given, context: undefined })
    expect(given).toHaveLength(2)
    expect(messages[0]).toEqual(user('first'))
    expect(provider.requests[1].messages[0]).toEqual(user('first'))
  })

  it('saves no empty answer, which some providers refuse in a history', async () => {
    const provider = new ScriptedProvider([[end]])
    const result = await createGateway({ model: 'm', provider }).run({ messages: [user('hi')], context: undefined })
    expect(result).toMatchObject({ text: '', messages: [user('hi')] })
  })

  it.each<[string, ModelMessage[]]>([
    ['nothing', []],
    ['a system message', [{ role: 'system', content: 'x' }, user('hi')]],
    ['an answer at the end', [user('hi'), { role: 'assistant', content: 'yes' }]],
    ['a result without its call', [user('hi'), { role: 'tool', toolCallId: 'a', toolName: 'echo', content: '' }]],
    [
      'a call without its result',
      [user('hi'), { role: 'assistant', content: '', toolCalls: [{ id: 'a', name: 'echo', arguments: {} }] }, user('go on')],
    ],
  ])('refuses a history with %s before it asks the model', async (_name, messages) => {
    const provider = new ScriptedProvider([[end]])
    const { error } = await failure(createGateway({ model: 'm', provider }).stream({ messages, context: undefined }))
    expect(error).toBeInstanceOf(TypeError)
    expect(provider.requests).toHaveLength(0)
  })

  it('numbers the text by round, so that a remark before a tool call is not taken for the answer', async () => {
    const provider = new ScriptedProvider([
      [text('Looking'), ...call('a', 'echo', '{}'), end],
      [text('Done'), end],
    ])
    const events = await collect(createGateway({ model: 'm', provider, tools: [echo] }).stream('?', undefined))
    expect(events.filter(event => event.type === 'text-delta')).toEqual([
      { type: 'text-delta', text: 'Looking', round: 1 },
      { type: 'text-delta', text: 'Done', round: 2 },
    ])
  })

  it('adds up the usage of the rounds, where a provider repeats its running count', async () => {
    const provider = new ScriptedProvider([
      [usage(10), usage(10, 2), ...call('a', 'echo', '{}'), end],
      [usage(20, 5), end],
    ])
    const result = await createGateway({ model: 'm', provider, tools: [echo] }).run({ messages: [user('?')], context: undefined })
    expect(result.usage).toEqual({ inputTokens: 30, outputTokens: 7 })
  })

  it('leaves out a count that a round did not report, rather than give one that is too low', async () => {
    const provider = new ScriptedProvider([
      [usage(10, 2), ...call('a', 'echo', '{}'), end],
      [usage(20), end],
    ])
    const result = await createGateway({ model: 'm', provider, tools: [echo] }).run({ messages: [user('?')], context: undefined })
    expect(result.usage.outputTokens).toBeUndefined()
    expect(result.usage).toEqual({ inputTokens: 30, minimumOutputTokens: 2 })
  })

  it('stops through the signal of the input', async () => {
    const abort = new AbortController()
    abort.abort()
    const provider = new ScriptedProvider([[end]])
    await expect(createGateway({ model: 'm', provider }).run({ messages: [user('?')], context: undefined, signal: abort.signal })).rejects.toThrow()
    expect(provider.requests).toHaveLength(0)
  })
})
