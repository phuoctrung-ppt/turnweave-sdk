import { describe, expect, it } from 'vitest'
import {
  conversationOf,
  createGateway,
  streamContinuations,
  type AddedMessage,
  type GatewayEvent,
  type GatewayOptions,
  type RunState,
  type Tool,
} from '@turnweave/gateway'
import { ScriptedProvider, call, collect, end, text, type Round } from './scripted.ts'

const say = (value: string): Round => [text(value), end]
const use = (id: string, name: string): Round => [...call(id, name, '{}'), end]
const json = (value: unknown) => say(JSON.stringify(value))
const contract = (goal: string, taskKind: string, ...ids: string[]) =>
  json({ goal, taskKind, criteria: ids.map(id => ({ id, text: id })), steps: [{ id: 's1', text: 'Begin' }] })
const pass = (criterionIds: string[], evidenceIds: string[]) => json({ passed: true, criterionIds, evidenceIds, issues: [] })

/** `writes`: what the user writes while the tool of that name runs. */
function setup(rounds: Round[], writes: Record<string, AddedMessage[]>, options: Partial<GatewayOptions<undefined>> = {}) {
  const queue: AddedMessage[] = []
  const saved: RunState[] = []
  const tool = (name: string, effect: 'read' | 'write'): Tool<undefined> => ({
    name,
    description: '',
    effect,
    inputSchema: { type: 'object' },
    execute: async () => {
      queue.push(...(writes[name] ?? []))
      return `${name} ok`
    },
  })
  const provider = new ScriptedProvider(rounds)
  const ai = createGateway({
    model: 'm',
    provider,
    tools: [tool('find', 'read'), tool('pay', 'write')],
    authorize: () => 'allow',
    onCheckpoint: async state => void saved.push(JSON.parse(JSON.stringify(state))),
    ...options,
  })
  const takeMessages = () => queue.splice(0)
  const input = { messages: [{ role: 'user' as const, content: 'Pay order 7' }], context: undefined, takeMessages }
  return { ai, provider, queue, saved, takeMessages, start: () => collect(ai.stream(input)) }
}
const done = (events: GatewayEvent[]) => events.at(-1) as Extract<GatewayEvent, { type: 'done' }>
const told = (provider: ScriptedProvider, index: number) => provider.requests[index].messages.at(-1)!.content

describe('a message that the user writes during a turn', () => {
  it('reaches the model with the next request, behind the results', async () => {
    const { start, provider, queue } = setup([use('a', 'find'), say('Both')], { find: [{ content: 'And order 8' }] })
    const events = await start()
    expect(events.map(({ type }) => type)).toEqual(['tool-call', 'tool-result', 'user-message', 'text-delta', 'done'])
    expect(provider.requests[1].messages.slice(-2)).toMatchObject([{ role: 'tool' }, { role: 'user', content: 'And order 8' }])
    expect(done(events).messages.map(({ role }) => role)).toEqual(['user', 'assistant', 'tool', 'user', 'assistant'])
    expect(queue).toEqual([])
  })

  it('becomes one with others, so that user and assistant take turns', async () => {
    const image = { sha256: 'x', mediaType: 'image/png' as const, width: 1, height: 1, bytes: 1, name: 'a.png' }
    const { start } = setup([use('a', 'find'), say('Yes')], { find: [{ content: 'One' }, { content: 'Two', images: [image] }] })
    const events = await start()
    expect(events.filter(({ type }) => type === 'user-message')).toHaveLength(2)
    expect(done(events).messages[3]).toEqual({ role: 'user', content: 'One\n\nTwo', images: [image] })
  })

  it('stays in the queue when the turn is about to end', async () => {
    const { ai, queue, takeMessages } = setup([say('Done')], {})
    queue.push({ content: 'And order 8' })
    const result = await ai.run({ messages: [{ role: 'user', content: 'Hi' }], context: undefined, takeMessages })
    expect(result.messages).toHaveLength(2)
    expect(queue).toHaveLength(1)
  })

  it('is saved at once, also when nothing was written yet', async () => {
    const { start, saved, ai } = setup([use('a', 'find'), say('Yes'), say('Again')], { find: [{ content: 'And order 8' }] })
    await start()
    expect(saved).toHaveLength(1)
    expect(conversationOf(saved[0]).slice(-2)).toMatchObject([{ content: 'And order 8' }, { role: 'assistant' }])
    const result = await ai.run({ state: saved[0], decisions: [], context: undefined })
    expect(result).toMatchObject({ type: 'done', text: 'Again' })
  })

  it('is heard after a decision of the user', async () => {
    const { ai, takeMessages, provider } = setup(
      [use('a', 'pay'), say('Paid')],
      { pay: [{ content: 'And order 8' }] },
      { authorize: () => 'ask', onCheckpoint: undefined },
    )
    const input = { messages: [{ role: 'user' as const, content: 'Pay' }], context: undefined, signal: new AbortController().signal, takeMessages }
    await collect(streamContinuations(ai, input, ({ pending }) => pending.map(({ id }) => ({ callId: id, type: 'approve' }))))
    expect(told(provider, 1)).toBe('And order 8')
  })

  it('ends the turn when it cannot be read', async () => {
    const { ai } = setup([use('a', 'find')], {})
    const run = (takeMessages: () => never) => ai.run({ messages: [{ role: 'user', content: 'Hi' }], context: undefined, takeMessages })
    await expect(run(() => ['And'] as never)).rejects.toThrow(/takeMessages/)
  })
})

describe('with a loop', () => {
  const loop = { loop: {} }

  it('changes the contract, and the answer is verified against the new one', async () => {
    const { start, provider } = setup(
      [
        contract('Look', 'analysis', 'c1'),
        use('a', 'find'),
        contract('Look and pay', 'action', 'c1', 'c2'),
        use('b', 'pay'),
        say('Both'),
        pass(['c1', 'c2'], ['E2']),
      ],
      { find: [{ content: 'Pay it too' }] },
      loop,
    )
    const events = await start()
    expect(events.flatMap(event => (event.type === 'contract' ? [event.contract.goal] : []))).toEqual(['Look', 'Look and pay'])
    expect(told(provider, 2)).toMatch(/Pay it too[\s\S]*"goal":"Look"/)
    expect(told(provider, 3)).toMatch(/^Pay it too[\s\S]*Look and pay/)
    expect(done(events)).toMatchObject({ text: 'Both', outcome: 'verified', evidence: [{ callId: 'a' }, { callId: 'b' }] })
    expect(JSON.stringify(done(events).messages)).not.toContain('Task contract')
  })

  it('adds the words of the user when the model writes no contract', async () => {
    const { start } = setup(
      [contract('Look', 'analysis', 'c1'), use('a', 'find'), say('?'), say('?'), say('Both'), pass(['c1', 'added2'], ['E1'])],
      { find: [{ content: 'Is it urgent?' }] },
      loop,
    )
    const events = await start()
    expect(events.filter(({ type }) => type === 'contract').at(-1)).toMatchObject({
      contract: { criteria: [{ id: 'c1' }, { id: 'added2', text: 'Is it urgent?' }] },
    })
    expect(done(events).outcome).toBe('verified')
  })

  it('needs no contract for a thank you', async () => {
    const { start, provider } = setup(
      [contract('Look', 'analysis', 'c1'), use('a', 'find'), say('Paid'), pass(['c1'], ['E1'])],
      { find: [{ content: 'cảm ơn bạn' }] },
      loop,
    )
    expect(done(await start()).outcome).toBe('verified')
    expect(provider.requests).toHaveLength(4)
  })

  it('stays in the queue once little is left of the limits', async () => {
    const { start, queue } = setup(
      [contract('Look', 'analysis', 'c1'), use('a', 'find'), say('Paid'), pass(['c1'], ['E1'])],
      { find: [{ content: 'And order 8' }] },
      { ...loop, limits: { maxRounds: 6 } },
    )
    expect(done(await start()).outcome).toBe('verified')
    expect(queue).toHaveLength(1)
  })

  it('goes into the contract of a turn that broke off before', async () => {
    const { start, saved, ai } = setup(
      [
        contract('Look', 'analysis', 'c1'),
        use('a', 'find'),
        [{ type: 'end', truncated: false }, end],
        contract('Look and pay', 'action', 'c2'),
        say('Need a card'),
        json({ passed: true, blocked: true }),
      ],
      { find: [{ content: 'Pay it too' }] },
      { ...loop, retry: false },
    )
    await expect(start()).rejects.toThrow()
    expect(saved.at(-1)!.loop!.added).toEqual(['Pay it too'])
    const events = await collect(ai.stream({ state: saved.at(-1)!, decisions: [], context: undefined }))
    expect(events.find(({ type }) => type === 'contract')).toMatchObject({ contract: { goal: 'Look and pay' } })
    expect(done(events).outcome).toBe('blocked')
  })
})
