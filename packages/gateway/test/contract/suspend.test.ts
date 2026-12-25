import { describe, expect, it, vi } from 'vitest'
import {
  LimitError,
  createGateway,
  type ClientTool,
  type Decision,
  type GatewayOptions,
  type GatewayResult,
  type RunState,
  type Tool,
  type ToolCall,
  type Verdict,
} from '@turnweave/gateway'
import { ScriptedProvider, call, collect, end, text, type Round } from './scripted.ts'

type User = { name: string }
const context = { name: 'an' }
const inputSchema = { type: 'object', properties: { code: { type: 'string' } }, required: ['code'], additionalProperties: false }
const ask = (id: string, name: string, code = id) => call(id, name, JSON.stringify({ code }))
const usage = { type: 'usage', usage: { inputTokens: 10, outputTokens: 1 } } as const

/** A host with a tool that writes and has to be approved, one that reads, and one for the browser. */
function host(rounds: Round[], options: Partial<GatewayOptions<User>> = {}) {
  const ran: string[] = []
  const tool = (name: string, effect: 'read' | 'write'): Tool<User> => ({
    name,
    description: '',
    effect,
    inputSchema,
    execute: async ({ code }) => {
      ran.push(`${name} ${code}`)
      return `${name} ${code} ok`
    },
  })
  const locate: ClientTool = { name: 'locate', description: '', effect: 'read', inputSchema }
  const provider = new ScriptedProvider(rounds)
  const ai = createGateway<User>({
    model: 'm',
    provider,
    tools: [tool('cancel', 'write'), tool('find', 'read'), locate],
    authorize: (_call, { effect }) => (effect === 'write' ? 'ask' : 'allow'),
    ...options,
  })
  return { ai, provider, ran }
}
const question = [{ role: 'user' as const, content: 'Cancel it' }]
/** As it comes back from a database. */
const stored = (result: GatewayResult): RunState => {
  if (result.type !== 'suspended') throw new Error('Not suspended')
  return JSON.parse(JSON.stringify(result.state))
}
const approve = (...ids: string[]): Decision[] => ids.map(callId => ({ callId, type: 'approve' }))

describe('a call that needs an approval', () => {
  it('ends the request, and runs in another process with the arguments that were approved', async () => {
    const beforeTool = vi.fn(async (given: ToolCall) => ({ arguments: { code: `${given.arguments.code}-checked` } }))
    const first = host([[text('I will cancel it.'), ...ask('a', 'cancel'), usage, end]], { beforeTool })
    const events = await collect(first.ai.stream({ messages: question, context }))
    expect(events.map(({ type }) => type)).toEqual(['text-delta', 'usage', 'tool-call', 'suspended'])
    const result = events.at(-1) as Extract<GatewayResult, { type: 'suspended' }>
    expect(result).toMatchObject({
      text: 'I will cancel it.',
      usage: { inputTokens: 10, outputTokens: 1 },
      pending: [{ id: 'a', name: 'cancel', arguments: { code: 'a-checked' }, reason: 'approval' }],
    })
    expect(first.ran).toEqual([])

    const second = host([[text('Done.'), usage, end]], { beforeTool })
    const rest = await collect(second.ai.stream({ state: stored(result), decisions: approve('a'), context }))
    expect(second.ran).toEqual(['cancel a-checked'])
    expect(beforeTool).toHaveBeenCalledOnce()
    // The first request has told of the call already.
    expect(rest).toMatchObject([
      { type: 'tool-result', id: 'a', name: 'cancel', ok: true },
      { type: 'text-delta', text: 'Done.', round: 2 },
      { type: 'usage' },
      { type: 'done', text: 'Done.', usage: { inputTokens: 20, outputTokens: 2 } },
    ])
    expect(second.provider.requests[0].messages).toMatchObject([
      { role: 'user' },
      { role: 'assistant', toolCalls: [{ id: 'a', arguments: { code: 'a' } }] },
      { role: 'tool', toolCallId: 'a', content: 'cancel a-checked ok' },
    ])
  })

  it('does not run when it is rejected, and the model learns why', async () => {
    const { ai, provider, ran } = host([
      [...ask('a', 'cancel'), end],
      [text('All right.'), end],
    ])
    const state = stored(await ai.run({ messages: question, context }))
    const events = await collect(ai.stream({ state, decisions: [{ callId: 'a', type: 'reject', reason: 'Wrong order.' }], context }))
    expect(ran).toEqual([])
    expect(events[0]).toEqual({ type: 'tool-result', id: 'a', name: 'cancel', ok: false })
    expect(provider.requests[1].messages.at(-1)).toMatchObject({ toolSuccess: false, content: expect.stringMatching(/not executed.*Wrong order\./) })
  })

  it('is denied after all when the rights are gone by then, or when they cannot be checked', async () => {
    for (const authorize of [
      () => ({ deny: 'No rights.' }),
      () => {
        throw new Error('x')
      },
    ] as Array<() => Verdict>) {
      const { ai } = host([[...ask('a', 'cancel'), end]])
      const state = stored(await ai.run({ messages: question, context }))
      const later = host([[end]], { authorize })
      await later.ai.run({ state, decisions: approve('a'), context })
      expect(later.ran).toEqual([])
    }
  })

  it('runs only if the tool still takes these arguments', async () => {
    const { ai } = host([[...ask('a', 'cancel'), end]])
    const state = stored(await ai.run({ messages: question, context }))
    for (const inputSchema of [{ type: 'object', required: ['reason'] }, undefined]) {
      const run = vi.fn(async () => '')
      const later = createGateway<User>({
        model: 'm',
        provider: new ScriptedProvider([[text('ok'), end]]),
        authorize: () => 'allow',
        tools: inputSchema ? [{ name: 'cancel', description: '', effect: 'write', inputSchema, execute: run }] : [],
      })
      expect(await later.run({ state, decisions: approve('a'), context })).toMatchObject({
        type: 'done',
        messages: expect.arrayContaining([expect.objectContaining({ toolSuccess: false })]),
      })
      expect(run).not.toHaveBeenCalled()
    }
  })

  it('holds back what beforeTool answered until then', async () => {
    const { ai, ran } = host([[...ask('a', 'cancel'), end], [end]], { beforeTool: async () => ({ output: { content: 'cached', data: 1 } }) })
    const events = await collect(ai.stream({ state: stored(await ai.run({ messages: question, context })), decisions: approve('a'), context }))
    expect(events[0]).toEqual({ type: 'tool-result', id: 'a', name: 'cancel', ok: true, data: 1 })
    expect(ran).toEqual([])
  })
})

describe('several calls', () => {
  it('run in the order of the model, and all questions are asked at once', async () => {
    const { ai, ran, provider } = host([
      [...ask('1', 'find'), ...ask('2', 'cancel'), ...ask('3', 'find'), ...ask('4', 'cancel'), ...ask('5', 'nope'), end],
      [text('ok'), end],
    ])
    const first = await ai.run({ messages: question, context })
    expect(ran).toEqual(['find 1'])
    expect(first).toMatchObject({ type: 'suspended', pending: [{ id: '2' }, { id: '4' }] })

    // One answer is missing, so that what stands behind it waits. The other answer is kept.
    const second = await ai.run({ state: stored(first), decisions: approve('4'), context })
    expect(ran).toEqual(['find 1'])
    expect(second).toMatchObject({ type: 'suspended', pending: [{ id: '2' }] })
    expect(stored(second).runId).toBe(stored(first).runId)

    expect(await ai.run({ state: stored(second), decisions: approve('2'), context })).toMatchObject({ type: 'done', text: 'ok' })
    expect(ran).toEqual(['find 1', 'cancel 2', 'find 3', 'cancel 4'])
    expect(provider.requests).toHaveLength(2)
  })
})

describe('a tool of the client', () => {
  const result = (output: Extract<Decision, { type: 'result' }>['output']): Decision[] => [{ callId: 'a', type: 'result', output }]

  it('suspends the turn until the result is there, which passes afterTool like any other', async () => {
    const { ai, provider } = host(
      [
        [...ask('a', 'locate'), end],
        [text('ok'), end],
      ],
      { afterTool: async (_call, { content }) => content.toUpperCase() },
    )
    const first = await ai.run({ messages: question, context })
    expect(first).toMatchObject({ pending: [{ id: 'a', name: 'locate', reason: 'client-tool' }] })
    expect((await ai.run({ state: stored(first), decisions: result('hanoi'), context })).type).toBe('done')
    expect(provider.requests[1].messages.at(-1)).toMatchObject({ role: 'tool', content: 'HANOI' })
  })

  it('may need an approval first', async () => {
    const { ai } = host(
      [
        [...ask('a', 'locate'), end],
        [text('ok'), end],
      ],
      { authorize: () => 'ask' },
    )
    const first = await ai.run({ messages: question, context })
    expect(first).toMatchObject({ pending: [{ reason: 'approval' }] })
    const second = await ai.run({ state: stored(first), decisions: approve('a'), context })
    expect(second).toMatchObject({ pending: [{ reason: 'client-tool' }] })
    expect((await ai.run({ state: stored(second), decisions: result({ content: 'no signal', isError: true }), context })).type).toBe('done')
  })
})

describe('the state', () => {
  const suspended = async () => stored(await host([[...ask('a', 'cancel'), ...ask('b', 'locate'), end]]).ai.run({ messages: question, context }))

  it.each<[string, Decision[]]>([
    ['on an unknown call', approve('zz')],
    ['given twice', [...approve('a'), { callId: 'a', type: 'reject' }]],
    ['that fits the other kind of call', [{ callId: 'a', type: 'result', output: 'x' }]],
    ['that approves what the client has to run', approve('b')],
    ['with a result that is no text', [{ callId: 'b', type: 'result', output: 5 as never }]],
    ['of an unknown type', [{ callId: 'a', type: 'yes' as 'approve' }]],
  ])('refuses a decision %s before anything runs', async (_name, decisions) => {
    const { ai, ran, provider } = host([[end]])
    await expect(ai.run({ state: await suspended(), decisions: [...decisions], context })).rejects.toThrow(TypeError)
    expect([...ran, ...provider.requests]).toEqual([])
  })

  it.each<[string, (state: RunState) => unknown]>([
    ['of another version', state => ({ ...state, schemaVersion: 2 })],
    ['that is none', () => null],
    ['without its calls', state => ({ ...state, calls: [] })],
    ['with a call that the model did not make', state => ({ ...state, calls: [{ ...state.calls[0], id: 'x' }, state.calls[1]] })],
    ['with the same call twice', state => ({ ...state, calls: [state.calls[0], state.calls[0]] })],
    ['without its counts', state => ({ ...state, used: undefined })],
  ])('is refused %s', async (_name, change) => {
    const state = change(await suspended()) as RunState
    await expect(host([]).ai.run({ state, decisions: [], context })).rejects.toThrow(TypeError)
  })

  it('is not changed, so that a request which failed can be repeated', async () => {
    const state = await suspended()
    const before = structuredClone(state)
    await host([[end]]).ai.run({ state, decisions: [...approve('a'), { callId: 'b', type: 'result', output: 'x' }], context })
    expect(state).toEqual(before)
  })

  it('keeps the bounds of the turn', async () => {
    const limits = { maxRounds: 2, maxToolCalls: 2 }
    const { ai } = host(
      [
        [...ask('a', 'cancel'), end],
        [...ask('b', 'cancel'), end],
      ],
      { limits },
    )
    const state = stored(await ai.run({ messages: question, context }))
    await expect(ai.run({ state, decisions: approve('a'), context })).rejects.toMatchObject({ code: 'max_rounds' })
    const many = host([[...ask('b', 'find'), ...ask('c', 'find'), end]], { limits: { ...limits, maxRounds: 9 } })
    await expect(many.ai.run({ state, decisions: approve('a'), context })).rejects.toMatchObject({ code: 'max_tool_calls' })
    await expect(host([], { limits: { maxRounds: 1 } }).ai.run({ state, decisions: approve('a'), context })).rejects.toThrow(LimitError)
  })
})

it('gives a conversation to go on with when the user asks something else', async () => {
  const { ai, provider, ran } = host([
    [...ask('a', 'cancel'), ...ask('b', 'find'), end],
    [text('Hi.'), end],
  ])
  const { messages } = await ai.run({ messages: question, context })
  expect((await ai.run({ messages: [...messages, { role: 'user', content: 'Hello?' }], context })).text).toBe('Hi.')
  expect(ran).toEqual([])
  expect(provider.requests[1].messages.map(({ role }) => role)).toEqual(['user', 'assistant', 'tool', 'tool', 'user'])
  expect(provider.requests[1].messages[2].content).toMatch(/did not decide/)
})
