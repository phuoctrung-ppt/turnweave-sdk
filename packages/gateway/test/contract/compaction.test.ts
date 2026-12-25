import { describe, expect, it, vi } from 'vitest'
import {
  ConfigError,
  ProviderError,
  createGateway,
  type GatewayEvent,
  type GatewayOptions,
  type ModelMessage,
  type ModelRequest,
  type ReadTool,
} from '@turnweave/gateway'
import { TokenEstimate, sizeOf, split, transcript } from '../../src/agent/compaction.ts'
import { ScriptedProvider, call, collect, end, failure, text, type Round } from './scripted.ts'

const user = (content: string): ModelMessage => ({ role: 'user', content })
const answer = (content: string): ModelMessage => ({ role: 'assistant', content })
const lookup = (id: string, content: string): ModelMessage[] => [
  { role: 'assistant', content: '', toolCalls: [{ id, name: 't', arguments: { id } }] },
  { role: 'tool', toolCallId: id, toolName: 't', content },
]
const big = (letter: string, bytes = 3_000) => letter.repeat(bytes)
const usage = (inputTokens: number) => ({ type: 'usage' as const, usage: { inputTokens, outputTokens: 1 } })

const isSummary = (request: ModelRequest) => request.tools.length === 0
const compactions = (events: GatewayEvent[]) => events.filter(event => event.type === 'compaction')
const done = (events: GatewayEvent[]) => {
  const last = events.at(-1)!
  if (last.type !== 'done') throw new Error('Expected done')
  return last
}

function setup(rounds: readonly Round[], options: Partial<GatewayOptions<number>> = {}, result = 'fine') {
  const provider = new ScriptedProvider(rounds)
  const tool: ReadTool<number> = { name: 't', description: '', effect: 'read', inputSchema: { type: 'object' }, execute: async () => result }
  const ai = createGateway<number>({ model: 'm', provider, tools: [tool], retry: false, ...options })
  return { ai, provider, turn: (messages: ModelMessage[], context = 0, signal?: AbortSignal) => collect(ai.stream({ messages, context, signal })) }
}

/** What a provider would refuse: a call without its result, or two messages in a row from the same side. */
function expectSound(messages: readonly ModelMessage[]) {
  const talk = messages.filter(message => message.role !== 'system')
  expect(talk[0].role).toBe('user')
  talk.forEach((message, index) => {
    const before = talk[index - 1]
    if (message.role === 'user' || (message.role === 'assistant' && before?.role !== 'tool')) expect(before?.role).not.toBe(message.role)
    if (message.role === 'assistant') {
      const results = talk.slice(index + 1, index + 1 + (message.toolCalls?.length ?? 0))
      expect(results.map(result => result.role === 'tool' && result.toolCallId)).toEqual((message.toolCalls ?? []).map(({ id }) => id))
    }
  })
}

const old = [user('first'), ...lookup('a', big('A')), answer('one'), user('second'), ...lookup('b', big('B')), answer('two')]

describe('compaction', () => {
  it('changes nothing without the option, below the maximum, or when the function says so', async () => {
    for (const compaction of [undefined, { maxInputTokens: 100_000 }, { maxInputTokens: () => undefined }]) {
      const { turn, provider } = setup([[text('ok'), end]], { compaction })
      const events = await turn([...old, user('?')])
      expect(compactions(events)).toEqual([])
      expect(provider.requests[0].messages).toEqual([...old, user('?')])
    }
  })

  it('first removes old tool results, without asking the model', async () => {
    const { turn, provider } = setup([[text('ok'), end]], { compaction: { maxInputTokens: 1_900 } })
    const given = [...old, user('?')]
    const copy = structuredClone(given)
    const events = await turn(given)
    expect(compactions(events)).toEqual([
      { type: 'compaction', summarized: false, beforeTokens: expect.any(Number), afterTokens: expect.any(Number) },
    ])
    expect(provider.requests).toHaveLength(1)
    const sent = provider.requests[0].messages
    expect(sent.map(({ role }) => role)).toEqual(given.map(({ role }) => role))
    expect(JSON.stringify(sent)).not.toMatch(/AAA|BBB/)
    expect(sent[2].content).toMatch(/removed to save space/)
    expect(done(events).messages).toEqual([...sent, answer('ok')])
    expect(given).toEqual(copy)
  })

  it('then lets the model summarize, and goes on with the summary', async () => {
    const history = [user('Never touch main.'), answer(big('x')), user('second'), answer(big('y'))]
    const { turn, provider } = setup(
      [
        [usage(50), text('User: never touch main.'), end],
        [usage(20), text('ok'), end],
      ],
      { compaction: { maxInputTokens: 1_000 }, instructions: 'SYSTEM', limits: { maxOutputTokens: 300 } },
    )
    const events = await turn([...history, user('now?')])
    const [summary, main] = provider.requests
    expect(isSummary(summary)).toBe(true)
    // The reply limit of the host is meant for answers.
    expect(summary.maxOutputTokens).toBeUndefined()
    expect(summary.messages[1].content).toContain('Never touch main.')
    expect(main.messages.map(({ role }) => role)).toEqual(['system', 'user', 'assistant', 'user'])
    expect(main.messages[1].content).toContain('User: never touch main.')
    expect(main.messages.at(-1)).toEqual(user('now?'))
    expectSound(main.messages)
    expect(events[0]).toMatchObject({ type: 'compaction', summarized: true })
    // Nothing of the summary looks like a part of the answer, but its tokens are counted.
    expect(events.filter(event => event.type === 'usage' || event.type === 'text-delta')).toHaveLength(2)
    expect(done(events)).toMatchObject({ text: 'ok', usage: { inputTokens: 70, outputTokens: 2 } })
    expect(done(events).messages).toEqual([...main.messages.slice(1), answer('ok')])
  })

  it('works in the middle of a turn, keeps the question and never hides a result that the model has not seen', async () => {
    const question = user('Fix the parser')
    const rounds: Round[] = []
    const seen: ModelRequest[] = []
    for (let i = 0; i < 12; i++)
      rounds.push(async function* (request) {
        if (isSummary(request)) {
          yield text(`summary ${i}`)
          yield end
          return
        }
        seen.push(structuredClone(request))
        if (seen.length < 8) yield* call(`c${i}`, 't', '{}')
        else yield text('fixed')
        yield end
      })
    const { turn, provider } = setup(rounds, { compaction: { maxInputTokens: 2_000 }, limits: { maxRounds: 20 } }, big('R', 2_000))
    const events = await turn([user('hi'), answer('hello'), question])
    expect(done(events).text).toBe('fixed')
    expect(compactions(events).length).toBeGreaterThan(1)
    for (const { messages, tools } of seen) {
      expectSound(messages)
      expect(messages).toContainEqual(question)
      if (messages.at(-1)!.role === 'tool') expect(messages.at(-1)!.content).toBe(big('R', 2_000))
      expect(sizeOf(messages, tools) / 3).toBeLessThanOrEqual(2_000)
    }
    const summaries = provider.requests.filter(isSummary)
    // The work makes no sense without the request.
    for (const { messages } of summaries) expect(messages[1].content).toContain('Fix the parser')
    // The saved history is good for the next turn.
    const next = setup([[text('ok'), end]])
    await next.turn([...JSON.parse(JSON.stringify(done(events).messages)), user('thanks')])
    expectSound(next.provider.requests[0].messages)
  })

  it('goes on when the summary fails, and does not ask for another one in that turn', async () => {
    const broken: Round[] = [
      () => {
        throw new ProviderError('unknown', 'no', false)
      },
      [end],
      [text('half'), { type: 'end', truncated: true }],
      [text(big('z', 9_000).replace(/zzz/g, 'z y')), end],
    ]
    for (const round of broken) {
      const { turn, provider } = setup([round, [...call('c', 't', '{}'), end], [text('ok'), end]], { compaction: { maxInputTokens: 1_000 } })
      const events = await turn([user('a'), answer(big('x')), user('b'), answer(big('y')), user('?')])
      expect(done(events).text).toBe('ok')
      expect(compactions(events)).toEqual([])
      expect(provider.requests.filter(isSummary)).toHaveLength(1)
      expect(provider.requests[1].messages).toHaveLength(5)
    }
  })

  it('stops at once when the host aborts during the summary', async () => {
    const abort = new AbortController()
    const { ai, provider } = setup(
      [
        async function* () {
          abort.abort()
          yield text('x')
          yield end
        },
        [text('ok'), end],
      ],
      { compaction: { maxInputTokens: 500 } },
    )
    const { seen, error } = await failure(ai.stream({ messages: [user('a'), answer(big('x')), user('?')], context: 0, signal: abort.signal }))
    expect(error.name).toBe('AbortError')
    expect(seen).toEqual([])
    expect(provider.requests).toHaveLength(1)
  })

  it('does not summarize again and again when only the question or the last result is too long', async () => {
    const { turn, provider } = setup(
      [
        [...call('c', 't', '{}'), end],
        [text('ok'), end],
      ],
      { compaction: { maxInputTokens: 500 } },
      big('R', 9_000),
    )
    const events = await turn([user('hi'), answer('hello'), user(big('q', 9_000))])
    expect(compactions(events)).toEqual([])
    expect(provider.requests).toHaveLength(2)
  })

  it('believes the token count of the provider more than its own', async () => {
    const round = (id: string, tokens: number): Round => [usage(tokens), ...call(id, 't', '{}'), end]
    const seldom = setup([round('a', 100), round('b', 200), [text('ok'), end]], { compaction: { maxInputTokens: 3_000 } }, big('R', 2_500))
    expect(compactions(await seldom.turn([user('?')]))).toEqual([])
    const soon = setup(
      [round('a', 100), round('b', 2_900), [text('SUM'), end], [text('ok'), end]],
      { compaction: { maxInputTokens: 3_000 } },
      big('R', 2_500),
    )
    expect(compactions(await soon.turn([user('?')]))).toHaveLength(1)
  })

  it('asks the function with the context, and refuses a maximum that is no number', async () => {
    const maxInputTokens = vi.fn((context: number) => context)
    const { turn, ai } = setup([[text('ok'), end]], { compaction: { maxInputTokens } })
    await turn([user('?')], 5_000)
    expect(maxInputTokens.mock.calls).toEqual([[5_000]])
    expect((await failure(ai.stream({ messages: [user('?')], context: 0 }))).error).toBeInstanceOf(ConfigError)
    for (const wrong of [0, 1.5, NaN]) expect(() => setup([], { compaction: { maxInputTokens: wrong } })).toThrow(ConfigError)
  })
})

describe('compact', () => {
  it('summarizes all but the last exchange, without the option', async () => {
    const { ai, provider } = setup([[usage(9), text('SUM'), end]])
    const result = await ai.compact({ messages: old, focus: 'the parser' })
    expect(result).toMatchObject({ summarized: true, usage: { inputTokens: 9 } })
    expect(result.afterTokens).toBeLessThan(result.beforeTokens)
    expect(result.messages).toEqual([{ role: 'user', internal: true, content: expect.stringContaining('SUM') }, answer('two')])
    expect(provider.requests[0].messages[1].content).toMatch(/most attention to: the parser/)
    expectSound([...result.messages, user('next')])
  })

  it('leaves a history alone that has nothing to summarize or would not get shorter', async () => {
    const { ai, provider } = setup([[text('a summary that is longer than what it replaces'), end]])
    for (const messages of [[], [user('hi')]]) expect(await ai.compact({ messages })).toMatchObject({ messages, summarized: false })
    expect(provider.requests).toHaveLength(0)
    const short = [user('hi'), answer('hello')]
    expect(await ai.compact({ messages: short })).toMatchObject({ messages: short, summarized: false })
  })

  it('throws when the model fails, and for a broken history', async () => {
    const { ai } = setup([[end]])
    await expect(ai.compact({ messages: old })).rejects.toThrow('no usable summary')
    await expect(ai.compact({ messages: old.slice(0, 2) })).rejects.toThrow(TypeError)
    await expect(ai.compact({ messages: old, signal: AbortSignal.abort() })).rejects.toThrow(/abort/i)
  })
})

describe('the parts', () => {
  it('never separates calls from results, wherever the cut falls', () => {
    const history = [...old, user('?'), ...lookup('c', big('C')), ...lookup('d', 'short')]
    for (let recent = 0; recent < 12_000; recent += 250) {
      const { older, kept, shortened } = split(history, recent)
      expect(shortened).toHaveLength(history.length)
      expect(kept).toContainEqual(user('?'))
      expect(kept.slice(-2)).toEqual(history.slice(-2))
      expect(older.at(-1)?.role === 'assistant' && older.at(-1)).not.toHaveProperty('toolCalls')
    }
  })

  it('writes a transcript that fits, with what the user said kept longest', () => {
    const messages = [user(`KEEP ${big('u', 700)}`), ...lookup('a', big('é', 9_000)), answer('fine')]
    for (const most of [100_000, 10_000, 2_000, 400]) {
      const written = transcript(messages, most)
      expect(Buffer.byteLength(written)).toBeLessThanOrEqual(most + 100)
      expect(written).toContain('KEEP')
    }
    expect(transcript(messages, 2_000)).toContain(big('u', 700))
  })

  it('estimates from the last count, and distrusts one that is far too low', () => {
    const estimate = new TokenEstimate()
    expect(estimate.of(3_000)).toBe(1_000)
    estimate.learn(4_000, 1_000)
    expect(estimate.of(4_300)).toBe(1_100)
    expect(estimate.of(2_000)).toBe(500)
    estimate.learn(8_000, 0)
    expect(estimate.of(4_000)).toBe(1_000)
    estimate.learn(8_000, 3)
    expect(estimate.of(8_000)).toBe(1_000)
  })
})
