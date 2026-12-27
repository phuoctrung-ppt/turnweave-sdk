import { describe, expect, it, vi } from 'vitest'
import {
  ConfigError,
  createGateway,
  type Decision,
  type GatewayEvent,
  type GatewayOptions,
  type Loop,
  type ModelMessage,
  type RunState,
  type Tool,
} from '@turnweave/gateway'
import { ScriptedProvider, call, collect, end, failure, text, type Round } from './scripted.ts'

vi.setConfig({ testTimeout: 1_000 })

const inputSchema = { type: 'object', properties: { id: { type: 'string' } } }
const json = (value: unknown): Round => [text(JSON.stringify(value)), end]
const say = (value: string): Round => [text(value), end]
const use = (id: string, name: string, input: object = {}): Round => [...call(id, name, JSON.stringify(input)), end]
const contract = (taskKind: string, criteria = [{ id: 'c1', text: 'It is right' }]) =>
  json({ goal: 'Do it', taskKind, criteria, steps: [{ id: 's1', text: 'Begin' }] })
const pass = (...evidenceIds: string[]) => json({ passed: true, criterionIds: ['c1'], evidenceIds, issues: [] })
const fail = (issue: string) => json({ passed: false, criterionIds: [], evidenceIds: [], issues: [issue] })
const blocked = json({ passed: true, blocked: true, criterionIds: [], evidenceIds: [], issues: [] })

function setup(rounds: Round[], loop: Loop<undefined> = {}, options: Partial<GatewayOptions<undefined>> = {}) {
  const ran: string[] = []
  const results: Record<string, string[]> = {}
  const tool = (name: string, effect: 'read' | 'write'): Tool<undefined> => ({
    name,
    description: '',
    effect,
    inputSchema,
    execute: async () => {
      ran.push(name)
      return results[name]?.shift() ?? `${name} ok`
    },
  })
  const provider = new ScriptedProvider(rounds)
  const ai = createGateway({
    model: 'm',
    provider,
    tools: [tool('find', 'read'), tool('pay', 'write'), tool('test', 'write')],
    authorize: () => 'allow',
    loop,
    ...options,
  })
  const messages: ModelMessage[] = [{ role: 'user', content: 'Handle order 7' }]
  return {
    ran,
    results,
    provider,
    ai,
    start: () => ai.stream({ messages, context: undefined }),
    resume: (state: RunState, decisions: Decision[]) => ai.stream({ state: JSON.parse(JSON.stringify(state)), decisions, context: undefined }),
    /** The end of a request, which holds what the loop told the model. */
    told: (index: number) => provider.requests[index].messages.at(-1)!.content,
  }
}
const kinds = (events: GatewayEvent[]) => events.map(event => (event.type === 'phase' ? event.phase : event.type))
const last = (events: GatewayEvent[]) => events.at(-1) as Extract<GatewayEvent, { type: 'done' }>
const testLoop: Loop<undefined> = {
  requirements: (_contract, { changed }) => ({ check: changed }),
  evidence: ({ name }, { content }) => (name === 'test' ? { kind: 'check', name: 'tests', passed: content === 'pass' } : undefined),
}

describe('a task', () => {
  it('is planned, done and verified before the user sees the answer', async () => {
    const { start, provider } = setup([contract('analysis'), use('a', 'find'), say('It is paid'), pass('E1')])
    const events = await collect(start())
    expect(kinds(events)).toEqual(['preparing', 'contract', 'executing', 'tool-call', 'tool-result', 'verifying', 'text-delta', 'done'])
    expect(last(events)).toMatchObject({ text: 'It is paid', outcome: 'verified', evidence: [{ callId: 'a', kind: 'observation' }] })
    expect(provider.requests).toHaveLength(4)
  })

  it('leaves nothing of the loop in the conversation', async () => {
    const { start } = setup([contract('analysis'), say('Paid, I think'), fail('Not looked up'), use('a', 'find'), say('It is paid'), pass('a')])
    const { messages } = last(await collect(start()))
    expect(messages.map(({ role, content }) => [role, content])).toEqual([
      ['user', 'Handle order 7'],
      ['assistant', ''],
      ['tool', 'find ok'],
      ['assistant', 'It is paid'],
    ])
  })

  it('goes back to work with the reasons when the answer does not hold', async () => {
    const { start, told } = setup([contract('analysis'), use('a', 'find'), say('Wrong'), fail('Order 7 is open'), say('Right'), pass('E1')])
    const events = await collect(start())
    expect(events.find(({ type }) => type === 'held-back')).toEqual({ type: 'held-back', text: 'Wrong', issues: ['Order 7 is open'] })
    expect(told(4)).toMatch(/Order 7 is open[\s\S]*Wrong/)
    expect(events.filter(({ type }) => type === 'text-delta')).toMatchObject([{ text: 'Right', round: 5 }])
  })

  it('shows remarks between the calls, but no draft', async () => {
    const { start } = setup([contract('analysis'), [text('Let me look'), ...call('a', 'find', '{}'), end], say('Paid'), pass('E1')])
    const shown = (await collect(start())).flatMap(event => (event.type === 'text-delta' ? [event.text] : []))
    expect(shown).toEqual(['Let me look', 'Paid'])
  })
})

describe('without a task', () => {
  it('answers small talk in one request, and streams it', async () => {
    const { ai, provider } = setup([[text('Hel'), text('lo'), end]])
    const events = await collect(ai.stream('Xin chào bạn!', undefined))
    expect(events.filter(({ type }) => type === 'text-delta')).toHaveLength(2)
    expect(last(events)).toMatchObject({ text: 'Hello', outcome: 'answered', evidence: [] })
    expect(provider.requests[0].messages).toEqual([{ role: 'user', content: 'Xin chào bạn!' }])
  })

  it('does not verify a simple answer, but does so once a tool was used', async () => {
    const simple = setup([contract('answer', []), say('42')])
    expect(last(await collect(simple.start()))).toMatchObject({ outcome: 'answered' })
    const looked = setup([
      contract('answer', []),
      use('a', 'find'),
      say('42'),
      json({ passed: true, criterionIds: ['goal'], evidenceIds: ['E1'], issues: [] }),
    ])
    expect(last(await collect(looked.start()))).toMatchObject({ outcome: 'verified' })
  })

  it('passes on what no evidence can show, and only for an answer that passed', async () => {
    const verdict = (more: object) => json({ passed: true, criterionIds: ['goal'], evidenceIds: ['E1'], issues: [], ...more })
    const outcome = async (more: object) =>
      last(await collect(setup([contract('answer', []), use('a', 'find'), say('42'), verdict(more)]).start())) as unknown as Record<string, unknown>
    expect(await outcome({ unproven: ['Whether you like it', 'none', { text: 'A real phone' }, 'Three', 'Four'] })).toMatchObject({
      outcome: 'verified',
      unproven: ['Whether you like it', 'A real phone', 'Three'],
    })
    expect((await outcome({ unproven: 'Whether you like it' })).unproven).toEqual(['Whether you like it'])
    for (const unproven of [undefined, [], ['none'], 7]) expect(await outcome({ unproven })).not.toHaveProperty('unproven')
    expect(await outcome({ blocked: true, unproven: ['A real phone'] })).not.toHaveProperty('unproven')
  })

  it('changes nothing for a gateway that has no loop', async () => {
    const { start, provider } = setup([say('Hi')], undefined, { loop: undefined })
    expect(await collect(start())).toEqual([
      { type: 'text-delta', text: 'Hi', round: 1 },
      { type: 'done', text: 'Hi', messages: expect.any(Array), usage: {} },
    ])
    expect(provider.requests[0].messages).toHaveLength(1)
  })
})

describe('a verdict of the model', () => {
  it.each([
    ['cites nothing', pass(), /no evidence/],
    ['cites what does not exist', pass('E9'), /does not exist/],
    ['skips a criterion', json({ passed: true, criterionIds: ['c2'], evidenceIds: ['E1'], issues: [] }), /do not exist/],
    ['lists issues with its pass', json({ passed: true, criterionIds: ['c1'], evidenceIds: ['E1'], issues: ['No total'] }), /No total/],
  ])('does not count when it %s', async (_name, verdict, reason) => {
    const { start } = setup([contract('analysis'), use('a', 'find'), say('Paid'), verdict, say('Paid!'), pass('E1')])
    const events = await collect(start())
    expect(events.find(({ type }) => type === 'held-back')).toMatchObject({ issues: expect.arrayContaining([expect.stringMatching(reason)]) })
    expect(last(events).text).toBe('Paid!')
  })

  it('cannot pass an analysis that looked nothing up', async () => {
    const { start } = setup([contract('analysis'), say('Paid'), pass(), use('a', 'find'), say('Open'), pass('E1')])
    const events = await collect(start())
    expect(events.find(({ type }) => type === 'held-back')).toMatchObject({
      text: 'Paid',
      issues: [expect.stringMatching(/looked up/), expect.any(String)],
    })
    expect(last(events).text).toBe('Open')
  })

  it('cannot pass an action that did nothing, but lets a question to the user through', async () => {
    const done = setup([contract('action'), say('Refunded'), pass(), use('a', 'pay'), say('Refunded'), pass('E1')])
    expect(kinds(await collect(done.start())).filter(kind => kind === 'held-back')).toHaveLength(1)
    const asks = setup([contract('action'), say('Which order?'), blocked])
    expect(last(await collect(asks.start()))).toMatchObject({ text: 'Which order?', outcome: 'blocked' })
  })

  it('is asked for again when it is no JSON, and read when there is prose around it', async () => {
    const good = '```json\n{"passed": true, "criterionIds": ["c1"], "evidenceIds": ["e1"], "issues": ["none"],}\n```'
    const { start, told } = setup([contract('analysis'), use('a', 'find'), say('Paid'), say('Looks fine'), say(`Here you are: ${good}`)])
    expect(last(await collect(start()))).toMatchObject({ outcome: 'verified' })
    expect(told(4)).toMatch(/Correction/)
  })

  it('ends the turn when it never comes', async () => {
    const { start } = setup([contract('analysis'), use('a', 'find'), say('Paid'), say('?'), use('b', 'pay'), [end]])
    expect((await failure(start())).error).toMatchObject({ code: 'invalid_stream' })
  })
})

describe('evidence', () => {
  it('does not come from a call that failed or was refused, but a write that failed may have changed something', async () => {
    const execute = async () => {
      throw new Error('down')
    }
    const { start } = setup(
      [contract('action'), use('a', 'find'), use('b', 'pay'), say('It failed'), pass('E1')],
      {},
      {
        overrides: { find: { execute }, pay: { execute } },
      },
    )
    expect(last(await collect(start())).evidence).toMatchObject([{ callId: 'b', kind: 'change' }])
    const refused = setup([contract('action'), use('b', 'pay'), say('I may not'), blocked], {}, { authorize: () => ({ deny: 'No' }) })
    expect(last(await collect(refused.start()))).toMatchObject({ outcome: 'blocked', evidence: [] })
  })

  it('does not count any more when someone else changed the source', async () => {
    let version = '1'
    const { start } = setup(
      [
        contract('analysis'),
        use('a', 'find'),
        async function* () {
          version = '2'
          yield text('Paid')
          yield end
        },
        use('b', 'find'),
        say('Open'),
        pass('E1', 'E2'),
      ],
      { sourceVersion: () => version },
    )
    const events = await collect(start())
    expect(events.find(({ type }) => type === 'held-back')).toMatchObject({ issues: [expect.stringMatching(/someone else/)] })
    expect(last(events)).toMatchObject({ text: 'Open', evidence: [{ callId: 'a', outdated: true }, { callId: 'b' }] })
  })

  it('is taken as it is when the source never comes to rest', async () => {
    let version = 0
    const paid: Round = async function* () {
      version++
      yield text('Paid')
      yield end
    }
    const between = setup([contract('analysis'), use('a', 'find'), paid, use('b', 'find'), paid, use('c', 'find'), paid, pass('E3')], {
      sourceVersion: () => String(version),
    })
    const events = await collect(between.start())
    expect(events.filter(({ type }) => type === 'held-back')).toHaveLength(2)
    expect(last(events)).toMatchObject({ text: 'Paid', outcome: 'verified' })

    const always = setup([contract('analysis'), use('a', 'find'), use('b', 'find'), use('c', 'find'), say('Paid'), pass('E1')], {
      sourceVersion: () => String(version++),
    })
    expect(last(await collect(always.start()))).toMatchObject({ outcome: 'verified', evidence: [{ callId: 'c' }] })
  })

  it('counts a check at last, although each run disturbs the source', async () => {
    let version = 0
    const { start, results } = setup(
      [contract('action'), use('a', 'pay'), use('b', 'test'), use('c', 'test'), use('d', 'test'), say('Paid'), pass('E1', 'E4')],
      { ...testLoop, sourceVersion: () => String(version++) },
    )
    results.test = ['pass', 'pass', 'pass']
    expect(last(await collect(start()))).toMatchObject({ outcome: 'verified' })
  })

  it('keeps what was looked up before a change, for the facts from then', async () => {
    const rounds = [contract('action'), use('a', 'find'), use('b', 'pay'), say('Refunded 240')]
    const done = setup([...rounds, pass('E1', 'E2')])
    expect(last(await collect(done.start()))).toMatchObject({
      outcome: 'verified',
      evidence: [
        { callId: 'a', kind: 'observation', outdated: true },
        { callId: 'b', kind: 'change' },
      ],
    })
    expect(done.told(4)).toContain('"outdated":true')
    const alone = setup([...rounds, pass('E1'), say('Refunded'), pass('E2')])
    expect((await collect(alone.start())).find(({ type }) => type === 'held-back')).toMatchObject({
      issues: [expect.stringMatching(/before something changed/)],
    })
  })

  it('goes with the source, whatever the hook says of a write', async () => {
    let version = 0
    const { start } = setup(
      [contract('action'), use('a', 'test'), say('Tested'), pass('E1')],
      {
        evidence: testLoop.evidence,
        sourceVersion: () => String(version),
      },
      { overrides: { test: { execute: async () => (version++, 'pass') } } },
    )
    expect(last(await collect(start())).evidence).toMatchObject([{ kind: 'change' }])
  })

  it('ends the turn when the source cannot be read', async () => {
    const { start, provider } = setup([contract('analysis')], { sourceVersion: () => Promise.reject(new Error('no source')) })
    expect((await failure(start())).error.message).toBe('no source')
    expect(provider.requests).toHaveLength(1)
  })

  it('counts as usual when the hook throws, and the host hears of it', async () => {
    const onToolError = vi.fn()
    const evidence = () => {
      throw new Error('broken')
    }
    const { start } = setup([contract('analysis'), use('a', 'find'), say('Paid'), pass('E1')], { evidence }, { onToolError })
    expect(last(await collect(start())).evidence).toMatchObject([{ kind: 'observation' }])
    expect(onToolError).toHaveBeenCalledOnce()
  })
})

describe('a required check', () => {
  it('has to pass after the last change', async () => {
    const { start, results } = setup(
      [
        contract('action'),
        use('a', 'pay'),
        use('b', 'test'),
        say('Done'),
        pass('E2'),
        use('c', 'pay'),
        use('d', 'test'),
        say('Done now'),
        pass('E2'),
      ],
      testLoop,
    )
    results.test = ['fail', 'pass']
    const events = await collect(start())
    expect(events.find(({ type }) => type === 'held-back')).toMatchObject({ issues: [expect.stringMatching(/failed: tests/), expect.any(String)] })
    expect(last(events)).toMatchObject({
      text: 'Done now',
      outcome: 'verified',
      evidence: [{ kind: 'change' }, { kind: 'change' }, { kind: 'check', passed: true }],
    })
  })

  it('is run by the gateway when the answer lacks nothing else, without asking the model again', async () => {
    const { start, results, ran, provider } = setup([contract('action'), use('a', 'pay'), say('Done'), pass('E1', 'E2')], {
      ...testLoop,
      missingCheck: () => ({ name: 'test', arguments: {} }),
    })
    results.test = ['pass']
    expect(last(await collect(start()))).toMatchObject({ text: 'Done', outcome: 'verified' })
    expect(ran).toEqual(['pay', 'test'])
    expect(provider.requests).toHaveLength(4)
  })

  it('tells the model when its own run failed', async () => {
    const { start, results, told } = setup([contract('action'), use('a', 'pay'), say('Done'), say('The tests fail'), blocked], {
      ...testLoop,
      missingCheck: () => ({ name: 'test', arguments: {} }),
    })
    results.test = ['fail']
    expect(last(await collect(start()))).toMatchObject({ outcome: 'blocked' })
    expect(told(3)).toMatch(/failed: tests/)
  })
})

it('reviews when asked to, and only after the verification', async () => {
  const { start } = setup(
    [
      contract('answer'),
      say('One'),
      pass(),
      json({ passed: false, issues: ['Too short'] }),
      say('One and two'),
      pass(),
      json({ passed: true, issues: [] }),
    ],
    { requirements: () => ({ review: true }) },
  )
  const events = await collect(start())
  expect(kinds(events).filter(kind => ['reviewing', 'held-back'].includes(kind))).toEqual(['reviewing', 'held-back', 'reviewing'])
  expect(last(events)).toMatchObject({ text: 'One and two', outcome: 'verified' })
})

describe('without progress', () => {
  it('tells the model once why an answer was held back, before the work that follows', async () => {
    const { start, provider } = setup([
      contract('analysis'),
      use('a', 'find'),
      say('Wrong'),
      fail('Order 7 is open'),
      use('b', 'find', { id: '7' }),
      use('c', 'find', { id: '8' }),
      say('Right'),
      pass('E1'),
    ])
    expect(last(await collect(start()))).toMatchObject({ text: 'Right', outcome: 'verified' })
    const told = (index: number) =>
      provider.requests[index].messages.map(({ role, content }) =>
        content.includes('[Not done yet]') ? 'why' : content.includes('since your answer was held back') ? 'go on' : role,
      )
    expect(told(4).slice(-2)).toEqual(['tool', 'why'])
    expect(told(5).slice(-5)).toEqual(['tool', 'why', 'assistant', 'tool', 'go on'])
    expect(told(6).slice(-7)).toEqual(['tool', 'why', 'assistant', 'tool', 'assistant', 'tool', 'go on'])
  })

  it('stops after answers that kept being held back', async () => {
    const { start } = setup([contract('analysis'), say('A'), fail('x'), say('B'), fail('x')], { maxRejections: 2 })
    const { seen, error } = await failure(start())
    expect(error).toMatchObject({ code: 'no_progress' })
    expect(seen.at(-1)).toMatchObject({ type: 'held-back', text: 'B' })
  })

  it('reminds the model of a repeating result, then does not run the call once', async () => {
    const rounds = Array.from({ length: 6 }, (_, index) => use(`a${index}`, 'find', { id: '7' }))
    const { start, told, ran } = setup([contract('analysis'), ...rounds, say('Paid'), pass('E1')])
    const events = await collect(start())
    expect(told(4)).toMatch(/same result 3 times/)
    expect(ran).toHaveLength(5)
    expect(events.filter(event => event.type === 'tool-result' && !event.ok)).toMatchObject([{ id: 'a5' }])
  })

  it('asks for a shorter answer when one was cut off or empty', async () => {
    const { start, told } = setup([
      contract('analysis'),
      use('a', 'find'),
      [text('On and on'), { type: 'end', truncated: true }],
      [end],
      say('Paid'),
      pass('E1'),
    ])
    expect(last(await collect(start())).text).toBe('Paid')
    expect(told(3)).toMatch(/cut off/)
    expect(told(4)).toMatch(/empty/)
  })

  it('takes a repeated prompt for no answer', async () => {
    const { start } = setup([contract('analysis'), use('a', 'find'), contract('analysis'), say('Paid\n\n[Task contract]\n{"goal":"x"}'), pass('E1')])
    expect(last(await collect(start())).text).toBe('Paid')
  })
})

describe('a contract that cannot be read', () => {
  it('is asked for once more, and then the request itself is the measure', async () => {
    const { start } = setup([say('Sure!'), say('Will do'), say('Paid'), json({ passed: true, criterionIds: [], evidenceIds: [], issues: [] })])
    const events = await collect(start())
    expect(events.find(({ type }) => type === 'contract')).toMatchObject({ contract: { criteria: [{ text: 'Handle order 7' }] } })
    expect(last(events)).toMatchObject({ outcome: 'verified' })
  })
})

describe('a turn that is suspended', () => {
  const authorize: GatewayOptions<undefined>['authorize'] = (_call, tool) => (tool.effect === 'write' ? 'ask' : 'allow')

  it('goes on with its contract and evidence in another process', async () => {
    const first = setup([contract('analysis'), use('a', 'find'), use('b', 'pay')], {}, { authorize })
    const { state } = (await collect(first.start())).at(-1) as Extract<GatewayEvent, { type: 'suspended' }>
    expect(state).toMatchObject({ schemaVersion: 2, loop: { evidence: [{ callId: 'a' }] } })
    const second = setup([say('Paid'), pass('E1'), say('Paid'), pass('E1')], {}, { authorize })
    const events = await collect(second.resume(state, [{ callId: 'b', type: 'reject' }]))
    expect(second.ran).toEqual([])
    expect(last(events)).toMatchObject({ outcome: 'verified', evidence: [{ callId: 'a' }] })
  })

  it('keeps the answer while the user decides on the check of the gateway', async () => {
    const loop: Loop<undefined> = { ...testLoop, missingCheck: () => ({ name: 'test', arguments: {} }) }
    const first = setup([contract('action'), use('a', 'pay'), say('Done')], loop, { authorize: ({ name }) => (name === 'test' ? 'ask' : 'allow') })
    const { state, pending } = (await collect(first.start())).at(-1) as Extract<GatewayEvent, { type: 'suspended' }>
    expect(pending).toMatchObject([{ name: 'test' }])
    const second = setup([pass('E2')], loop)
    second.results.test = ['pass']
    expect(last(await collect(second.resume(state, [{ callId: pending[0].id, type: 'approve' }])))).toMatchObject({
      text: 'Done',
      outcome: 'verified',
    })
  })

  it('does not go on without the loop, or with a state that was changed', async () => {
    const first = setup([contract('action'), use('b', 'pay')], {}, { authorize })
    const { state } = (await collect(first.start())).at(-1) as Extract<GatewayEvent, { type: 'suspended' }>
    const plain = setup([], undefined, { loop: undefined })
    expect((await failure(plain.resume(state, []))).error.message).toMatch(/`loop`/)
    const { loop: _, ...cut } = state
    expect((await failure(first.resume(cut, []))).error.message).toMatch(/incomplete/)
    const other = { ...state, loop: { ...state.loop!, contract: { ...state.loop!.contract, taskKind: 'x' } } }
    expect((await failure(first.resume(other, []))).error.message).toMatch(/incomplete/)
  })

  it('takes a client tool for evidence once the client has answered', async () => {
    const client = { name: 'locate', description: '', effect: 'read' as const, inputSchema }
    const { start } = setup([contract('analysis'), use('a', 'locate'), say('Hanoi'), pass('E1')], {}, { tools: [client] })
    const { state } = (await collect(start())).at(-1) as Extract<GatewayEvent, { type: 'suspended' }>
    const second = setup([say('Hanoi'), pass('E1')], {}, { tools: [client] })
    expect(last(await collect(second.resume(state, [{ callId: 'a', type: 'result', output: 'Hanoi' }])))).toMatchObject({ outcome: 'verified' })
  })
})

it('refuses options that cannot work', () => {
  expect(() => setup([], { maxRejections: 0 })).toThrow(ConfigError)
  expect(() => setup([], { kinds: [{ name: 'action', description: 'x' }] })).toThrow(/exists already/)
  expect(() => setup([], { kinds: [{ name: ' ', description: 'x' }] })).toThrow(ConfigError)
})

it('offers further kinds and guidance to the model', async () => {
  const { start, told } = setup([contract('refund'), use('a', 'pay'), say('Refunded'), pass('E1')], {
    kinds: [{ name: 'refund', description: 'giving money back.', work: 'change' }],
    guidance: { preparing: '- Amounts are in dong.', verifying: '- Check the amount.' },
  })
  expect(last(await collect(start()))).toMatchObject({ outcome: 'verified' })
  expect(told(0)).toMatch(/refund: giving money back[\s\S]*Amounts are in dong/)
  expect(told(3)).toMatch(/Check the amount/)
})

it('keeps question, contract and evidence when the history gets shorter', async () => {
  const { start, results, provider } = setup(
    [contract('analysis'), use('a', 'find', { id: '1' }), use('b', 'find', { id: '2' }), use('c', 'find', { id: '3' }), say('Paid'), pass('E1')],
    {},
    { compaction: { maxInputTokens: 6_000 } },
  )
  results.find = ['x', 'y', 'z'].map(letter => letter.repeat(6_000))
  const events = await collect(start())
  expect(kinds(events)).toContain('compaction')
  expect(provider.requests[4].messages.some(({ content }) => content.startsWith('Handle order 7\n\n[Task contract]'))).toBe(true)
  expect(last(events)).toMatchObject({ outcome: 'verified', evidence: [{ callId: 'a' }, { callId: 'b' }, { callId: 'c' }] })
})

describe('a request that is not clear', () => {
  const asking = (questions: unknown, criteria: unknown[] = []) => json({ goal: 'Refund', taskKind: 'action', criteria, steps: [], questions })

  it('is answered with a question, before any work', async () => {
    const { start, provider, told } = setup([asking(['Which order?'])])
    const events = await collect(start())
    expect(kinds(events)).toEqual(['preparing', 'clarifying', 'text-delta', 'done'])
    expect(last(events)).toMatchObject({ text: 'Which order?', outcome: 'blocked', evidence: [] })
    expect(last(events).messages).toEqual([
      { role: 'user', content: 'Handle order 7' },
      { role: 'assistant', content: 'Which order?' },
    ])
    expect(provider.requests).toHaveLength(1)
    expect(told(0)).toContain('"questions": []')
  })

  it('shows at most three questions, in whatever form they come', async () => {
    const { start } = setup([asking(['A?', { id: 'q2', text: 'B?' }, { text: 'C?' }, 'D?'])])
    expect(last(await collect(start())).text).toBe('1. A?\n2. B?\n3. C?')
  })

  it.each([[[]], [['none']], [''], [undefined], [[' ']], [{}]])('begins the work when the questions are %j', async questions => {
    const { start } = setup([asking(questions, ['c']), use('a', 'pay'), say('Done'), pass('E1')])
    expect(last(await collect(start()))).toMatchObject({ outcome: 'verified' })
  })

  it('is not asked about when nobody can answer', async () => {
    const { start, told } = setup([asking(['Which?'], ['c']), use('a', 'pay'), say('Done'), pass('E1')], { clarify: false })
    const events = await collect(start())
    expect(last(events)).toMatchObject({ outcome: 'verified' })
    expect(told(0)).not.toContain('"questions"')
  })
})

describe('a failed check', () => {
  const again = (recheck: Loop<undefined>['recheck']): Loop<undefined> => ({ ...testLoop, recheck })
  const begin = [contract('action'), use('a', 'pay'), use('b', 'test')]

  it('runs again after a change, without asking the model', async () => {
    const recheck = vi.fn(() => true)
    const { start, ran, results, provider } = setup([...begin, use('c', 'pay'), say('Done'), pass('E1', 'E3')], again(recheck))
    results.test = ['broken', 'pass']
    const events = await collect(start())
    expect(ran).toEqual(['pay', 'test', 'pay', 'test'])
    expect(last(events)).toMatchObject({ outcome: 'verified', evidence: [{}, {}, { kind: 'check', passed: true }] })
    expect(recheck).toHaveBeenCalledExactlyOnceWith({ id: expect.any(String), name: 'test', arguments: {} }, undefined, expect.any(AbortSignal))
    // The model sees the new result in its next request.
    expect(provider.requests[4].messages.filter(({ role }) => role === 'tool').map(({ content }) => content)).toEqual([
      'pay ok',
      'broken',
      'pay ok',
      'pass',
    ])
  })

  it('runs after every change until it passes, but not without one', async () => {
    const { start, ran, results } = setup(
      [...begin, use('c', 'pay'), use('d', 'find'), use('e', 'pay'), say('Done'), pass('E1', 'E4')],
      again(() => true),
    )
    results.test = ['1', '2', 'pass']
    expect(last(await collect(start()))).toMatchObject({ outcome: 'verified' })
    expect(ran).toEqual(['pay', 'test', 'pay', 'test', 'find', 'pay', 'test'])
  })

  it.each([
    ['the hook is missing', undefined, 'broken'],
    ['the hook says no', () => false, 'broken'],
    ['it had passed', () => true, 'pass'],
  ])('is left to the model when %s', async (_name, recheck, first) => {
    const { start, ran, results } = setup([...begin, use('c', 'pay'), use('d', 'test'), say('Done'), pass('E1', 'E3')], again(recheck))
    results.test = [first, 'pass']
    await collect(start())
    expect(ran).toEqual(['pay', 'test', 'pay', 'test'])
  })

  it('does not run again beyond the limit of calls', async () => {
    const { start, ran, results } = setup(
      [...begin, use('c', 'pay')],
      again(() => true),
      { limits: { maxToolCalls: 3 } },
    )
    results.test = ['broken']
    await expect(collect(start())).rejects.toThrow()
    expect(ran).toEqual(['pay', 'test', 'pay'])
  })

  it('is still known when the user decides on the change in another process', async () => {
    const options: Partial<GatewayOptions<undefined>> = { authorize: ({ id }) => (id === 'c' ? 'ask' : 'allow') }
    const { start, resume, ran, results } = setup(
      [...begin, use('c', 'pay'), say('Done'), pass('E1', 'E3')],
      again(() => true),
      options,
    )
    results.test = ['broken', 'pass']
    const paused = (await collect(start())).at(-1) as Extract<GatewayEvent, { type: 'suspended' }>
    expect(paused.type).toBe('suspended')
    expect(last(await collect(resume(paused.state, [{ callId: 'c', type: 'approve' }])))).toMatchObject({ outcome: 'verified' })
    expect(ran).toEqual(['pay', 'test', 'pay', 'test'])
  })
})

describe('a turn at its limits', () => {
  const two = (first: string, second: string): Round => [...call(first, 'find', '{"id":"1"}'), ...call(second, 'find', '{"id":"2"}'), end]

  it('runs the calls that fit, and ends with an answer that is marked as unfinished', async () => {
    const { start, ran, told, provider } = setup(
      [contract('analysis'), use('a', 'find'), two('b', 'c'), say('Half is done')],
      {},
      { limits: { maxToolCalls: 2 } },
    )
    const events = await collect(start())
    expect(ran).toEqual(['find', 'find'])
    expect(told(3)).toContain('[Limit reached]')
    expect(provider.requests).toHaveLength(4)
    const done = last(events)
    expect(done).toMatchObject({ type: 'done', text: 'Half is done', outcome: 'unfinished', evidence: [{ callId: 'a' }, { callId: 'b' }] })
    expect(done.messages.find(message => message.role === 'tool' && message.toolCallId === 'c')).toMatchObject({ toolSuccess: false })
    expect(JSON.stringify(done.messages)).not.toContain('[Limit reached]')
    expect(events.filter(({ type }) => type === 'text-delta')).toHaveLength(1)
  })

  it('verifies as usual when it uses exactly the calls it has', async () => {
    const { start } = setup([contract('analysis'), use('a', 'find'), say('Paid'), pass('E1')], {}, { limits: { maxToolCalls: 1 } })
    expect(last(await collect(start()))).toMatchObject({ outcome: 'verified' })
  })

  it('keeps the last round for the closing answer', async () => {
    const { start, told } = setup(
      [contract('action'), use('a', 'pay'), say('Paid, tests are open')],
      { requirements: () => ({ check: true }) },
      { limits: { maxRounds: 3 } },
    )
    expect(last(await collect(start()))).toMatchObject({ outcome: 'unfinished', text: 'Paid, tests are open' })
    expect(told(2)).toContain('A check has to pass')
  })

  it.each([
    ['max_tool_calls', { maxToolCalls: 1 }, [contract('analysis'), two('a', 'b'), use('c', 'find'), use('d', 'find')]],
    ['max_rounds', { maxRounds: 3 }, [contract('analysis'), use('a', 'find'), use('b', 'find')]],
  ] as [string, object, Round[]][])('throws %s when the model goes on calling tools', async (code, limits, rounds) => {
    const { start, ran } = setup(rounds, {}, { limits })
    await expect(collect(start())).rejects.toMatchObject({ code })
    expect(ran).toEqual(['find'])
  })

  it('tells the model once that the end is near', async () => {
    const rounds = [contract('analysis'), ...['a', 'b', 'c', 'd', 'e'].map(id => use(id, 'find', { id })), say('Paid'), pass('E1')]
    const { start, provider } = setup(rounds, {}, { limits: { maxToolCalls: 5, maxRounds: 30 } })
    expect(last(await collect(start()))).toMatchObject({ outcome: 'verified' })
    const warned = provider.requests.flatMap(({ messages }, index) =>
      messages.some(({ content }) => content.includes('are left in this turn')) ? [index] : [],
    )
    expect(warned).toEqual([5])
  })

  it('shortens old evidence for the verification, but names all of it', async () => {
    const ids = Array.from({ length: 45 }, (_, index) => `c${index}`)
    const { start, results, told } = setup(
      [contract('analysis'), ...ids.map(id => use(id, 'find', { id })), say('Paid'), pass('E1')],
      {},
      { limits: { maxRounds: 60 } },
    )
    results.find = ids.map(id => id + 'x'.repeat(290))
    expect(last(await collect(start()))).toMatchObject({ outcome: 'verified' })
    const prompt = told(47)
    expect(prompt).toContain('"E45"')
    expect(prompt).toContain('c44' + 'x'.repeat(290))
    expect(prompt).not.toContain('c4' + 'x'.repeat(100))
    expect(prompt).toContain('c4' + 'x'.repeat(78))
  })
})
