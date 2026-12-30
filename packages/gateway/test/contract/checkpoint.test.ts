import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import {
  conversationOf,
  createGateway,
  type Decision,
  type GatewayOptions,
  type GatewayResult,
  type RunState,
  type Tool,
  type ToolCall,
  type ToolMeta,
} from '@turnweave/gateway'
import { ScriptedProvider, call, collect, end, text, type Round } from './scripted.ts'

const inputSchema = { type: 'object', properties: { code: { type: 'string' } }, required: ['code'], additionalProperties: false }
const ask = (id: string, name: string, code = id) => call(id, name, JSON.stringify({ code }))
const question = [{ role: 'user' as const, content: 'Pay it' }]
const usage = { type: 'usage', usage: { inputTokens: 10, outputTokens: 1 } } as const
const input = { messages: question, context: undefined }

/** A host that keeps every checkpoint as its database would. */
function host(rounds: Round[], options: Partial<GatewayOptions<undefined>> = {}) {
  const log: string[] = []
  const metas: ToolMeta[] = []
  const saved: RunState[] = []
  const tool = (name: string, effect: 'read' | 'write'): Tool<undefined> => ({
    name,
    description: '',
    effect,
    inputSchema,
    execute: async ({ code }, _ctx, _signal, meta) => {
      log.push(`${name} ${code}`)
      metas.push(meta)
      return `${name} ${code} ok`
    },
  })
  const provider = new ScriptedProvider(rounds)
  const ai = createGateway({
    model: 'm',
    provider,
    tools: [tool('pay', 'write'), tool('find', 'read')],
    authorize: () => 'allow',
    onCheckpoint: async state => {
      log.push('save')
      saved.push(JSON.parse(JSON.stringify(state)))
    },
    ...options,
  })
  return { ai, provider, log, metas, saved }
}
const suspended = (result: GatewayResult) => {
  if (result.type !== 'suspended') throw new Error('Not suspended')
  return result
}
/** The checkpoint from right before a tool ran. */
const running = (saved: RunState[]) => saved.find(({ calls }) => calls[0]?.reason === 'unknown-outcome')!
/** The state while `pay a` ran, with two calls behind it. */
async function broken(
  rounds: Round[] = [
    [...ask('a', 'pay'), ...ask('b', 'find'), ...ask('c', 'pay'), usage, end],
    [text('ok'), end],
  ],
) {
  const first = host(rounds)
  await first.ai.run(input)
  return { state: running(first.saved), key: first.metas[0].operationKey }
}

describe('a checkpoint', () => {
  it('is saved when a write is asked for, and before and after it runs', async () => {
    const { ai, log, saved } = host([
      [...ask('1', 'find'), ...ask('a', 'pay'), ...ask('b', 'pay'), usage, end],
      [text('ok'), end],
    ])
    expect((await ai.run(input)).type).toBe('done')
    expect(log).toEqual(['save', 'find 1', 'save', 'pay a', 'save', 'save', 'pay b', 'save'])
    expect(saved.map(({ calls }) => calls.map(({ id, reason }) => [id, reason]))).toEqual([
      [
        ['1', undefined],
        ['a', undefined],
        ['b', undefined],
      ],
      [
        ['a', 'unknown-outcome'],
        ['b', undefined],
      ],
      [['b', undefined]],
      [['b', 'unknown-outcome']],
      [],
    ])
    expect(new Set(saved.map(({ runId }) => runId)).size).toBe(1)
    expect(saved[0]).toMatchObject({ used: { rounds: 1, toolCalls: 3 }, usage: { inputTokens: 10 } })
    const reading = host([[...ask('1', 'find'), end], [end]])
    await reading.ai.run(input)
    expect(reading.log).toEqual(['find 1'])
  })

  it('that cannot be saved ends the turn before the tool runs', async () => {
    const onToolError = vi.fn()
    const { ai, log, provider } = host([[...ask('a', 'pay'), end], [end]], {
      onToolError,
      onCheckpoint: async () => {
        throw new Error('disk full')
      },
    })
    await expect(ai.run(input)).rejects.toThrow('disk full')
    expect(log).toEqual([])
    expect(provider.requests).toHaveLength(1)
    expect(onToolError).not.toHaveBeenCalled()
  })

  it('is not waited for once the turn is cancelled, and then the tool does not run', async () => {
    const stop = new AbortController()
    const { ai, log } = host([[...ask('a', 'pay'), end]], {
      onCheckpoint: () => {
        stop.abort()
        return new Promise(() => {})
      },
    })
    await expect(ai.run({ ...input, signal: stop.signal })).rejects.toMatchObject({ name: 'AbortError' })
    expect(log).toEqual([])
  })

  it('is a copy, so that the host may change it', async () => {
    const { ai } = host(
      [
        [...ask('a', 'pay'), end],
        [text('ok'), end],
      ],
      {
        onCheckpoint: async state => {
          state.messages.length = 0
          state.calls.length = 0
        },
      },
    )
    expect((await ai.run(input)).messages).toHaveLength(4)
  })

  it('never says that a call was running which did not run', async () => {
    for (const options of [
      { authorize: () => ({ deny: 'No.' }) },
      { authorize: () => 'ask' },
      { beforeTool: async () => ({ output: 'cached' }) },
    ] as Partial<GatewayOptions<undefined>>[]) {
      const { ai, log, saved } = host([[...ask('a', 'pay'), end], [end]], options)
      await ai.run(input)
      expect(log).toEqual(['save'])
      expect(running(saved)).toBeUndefined()
    }
  })

  it('keeps the reply of the model while authorize asks a user', async () => {
    const stop = new AbortController()
    const first = host([[...ask('a', 'pay'), usage, end]], {
      authorize: () => {
        stop.abort()
        return new Promise(() => {})
      },
    })
    await expect(first.ai.run({ ...input, signal: stop.signal })).rejects.toMatchObject({ name: 'AbortError' })
    const beforeTool = vi.fn(async () => {})
    const later = host([[text('ok'), end]], { beforeTool })
    const events = await collect(later.ai.stream({ state: first.saved[0], decisions: [], context: undefined }))
    expect(events[0]).toEqual({ type: 'tool-call', id: 'a', name: 'pay' })
    expect(beforeTool).toHaveBeenCalledOnce()
    expect(later.log).toEqual(['save', 'pay a', 'save'])
    expect(later.provider.requests).toHaveLength(1)
  })

  it('after a tool lets the turn go on when the model fails, without running it again', async () => {
    const first = host([
      [...ask('a', 'pay'), usage, end],
      async function* () {
        throw new Error('model down')
      },
    ])
    await expect(first.ai.run(input)).rejects.toThrow('model down')
    const later = host([[text('Paid.'), usage, end]])
    expect(await later.ai.run({ state: first.saved.at(-1)!, decisions: [], context: undefined })).toMatchObject({
      type: 'done',
      text: 'Paid.',
      usage: { inputTokens: 20 },
    })
    expect(later.log).toEqual([])
    expect(later.provider.requests[0].messages.at(-1)).toMatchObject({ role: 'tool', content: 'pay a ok' })
  })
})

// Fixed v1 JSON shaped like the pre-refactor RunState schema; do not regenerate it from the current gateway.
const legacyRunning = JSON.stringify({
  schemaVersion: 1,
  runId: 'legacy-turn',
  messages: [
    { role: 'user', content: 'Pay it' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'a', name: 'pay', arguments: { code: 'a' } }] },
  ],
  calls: [{ id: 'a', name: 'pay', arguments: { code: 'a' }, reason: 'unknown-outcome', started: true }],
  used: { rounds: 1, toolCalls: 1 },
  usage: { inputTokens: 10, outputTokens: 1 },
})

it('resumes a fixed v1 checkpoint without repeating a write of unknown outcome', async () => {
  const state = JSON.parse(legacyRunning) as RunState
  const later = host([[text('Done.'), end]])
  const waiting = suspended(await later.ai.run({ state, decisions: [], context: undefined }))
  expect(waiting.pending).toMatchObject([{ id: 'a', reason: 'unknown-outcome' }])
  expect(waiting.pending[0].operationKey).toMatch(/^[0-9a-f]{64}$/)
  expect(waiting.state.runId).toBe('legacy-turn')
  const again = suspended(await later.ai.run({ state: JSON.parse(JSON.stringify(waiting.state)) as RunState, decisions: [], context: undefined }))
  expect(again.pending[0].operationKey).toBe(waiting.pending[0].operationKey)
  expect(later.log).toEqual([])
  expect(later.provider.requests).toHaveLength(0)
  const result = await later.ai.run({
    state: JSON.parse(JSON.stringify(waiting.state)) as RunState,
    decisions: [{ callId: 'a', type: 'result', output: 'paid already' }],
    context: undefined,
  })
  expect(result.type).toBe('done')
  expect(later.log).toEqual([])
  expect(later.provider.requests[0].messages.at(-1)).toMatchObject({ role: 'tool', content: 'paid already' })
})

describe('a call whose outcome is unknown', () => {
  it('suspends the turn and does not run by itself, nor do the calls behind it', async () => {
    const { state, key } = await broken()
    const authorize = vi.fn(() => 'allow' as const)
    const later = host([], { authorize })
    const result = suspended(await later.ai.run({ state, decisions: [], context: undefined }))
    expect(result.pending).toEqual([{ id: 'a', name: 'pay', arguments: { code: 'a' }, reason: 'unknown-outcome', operationKey: key }])
    expect(later.log).toEqual([])
    // For a user who asks something else: the model must not believe that nothing happened.
    expect(result.messages.find(message => message.role === 'tool' && message.toolCallId === 'a')).toMatchObject({
      toolSuccess: false,
      content: expect.stringMatching(/not known/),
    })
  })

  it('takes the result that the host has looked up, and the rest of the turn runs', async () => {
    const { state } = await broken()
    const { ai, log, provider } = host([[text('ok'), end]])
    const events = await collect(ai.stream({ state, decisions: [{ callId: 'a', type: 'result', output: 'paid already' }], context: undefined }))
    expect(log).toEqual(['find b', 'save', 'pay c', 'save'])
    // The broken request has not told of the calls behind it.
    expect(events.map(event => ('id' in event ? `${event.type} ${event.id}` : event.type))).toEqual([
      'tool-result a',
      'tool-call b',
      'tool-result b',
      'tool-call c',
      'tool-result c',
      'text-delta',
      'done',
    ])
    expect(provider.requests[0].messages.map(message => message.content)).toEqual(['Pay it', '', 'paid already', 'find b ok', 'pay c ok'])
  })

  it('runs again on approval with the same key, and a second crash is noticed too', async () => {
    const { state, key } = await broken()
    const { ai, metas, saved } = host([[text('ok'), end]], { authorize: () => 'ask' })
    const next = suspended(await ai.run({ state, decisions: [{ callId: 'a', type: 'approve' }], context: undefined }))
    expect(metas[0]).toEqual({ callId: 'a', operationKey: key })
    expect(saved[0].calls[0]).toMatchObject({ id: 'a', reason: 'unknown-outcome' })
    expect(next.pending).toMatchObject([
      { id: 'b', reason: 'approval' },
      { id: 'c', reason: 'approval' },
    ])
  })

  it.each<[string, Decision, Partial<GatewayOptions<undefined>>]>([
    ['given up', { callId: 'a', type: 'reject', reason: 'I will check.' }, {}],
    ['denied', { callId: 'a', type: 'approve' }, { authorize: () => ({ deny: 'No rights.' }) }],
    ['gone', { callId: 'a', type: 'approve' }, { tools: [] }],
  ])('is not said to have failed when it is %s', async (_name, decision, options) => {
    const { state } = await broken([[...ask('a', 'pay'), end], [end]])
    const { ai, provider, log } = host([[text('ok'), end]], options)
    await ai.run({ state, decisions: [decision], context: undefined })
    expect(log).toEqual([])
    const { content } = provider.requests[0].messages.at(-1)!
    expect(content).toMatch(/not known whether pay took effect/)
    expect(content).not.toMatch(/not executed/)
  })

  it('has beforeTool see each call behind it exactly once', async () => {
    const beforeTool = vi.fn(async ({ arguments: { code } }: ToolCall) => ({ arguments: { code: `${code}!` } }))
    const first = host([[...ask('a', 'pay'), ...ask('b', 'find'), end], [end]], { beforeTool })
    await first.ai.run(input)
    beforeTool.mockClear()
    const { ai, log } = host([[end]], { beforeTool })
    await ai.run({ state: running(first.saved), decisions: [{ callId: 'a', type: 'result', output: 'x' }], context: undefined })
    expect(beforeTool).toHaveBeenCalledOnce()
    expect(log).toEqual(['find b!'])
  })

  it('keeps a wrong call and a rejection behind it as they are', async () => {
    const first = host([[...ask('a', 'pay'), ...call('b', 'pay', '{oops'), end], [end]])
    await first.ai.run(input)
    const later = host([[end]])
    await later.ai.run({ state: running(first.saved), decisions: [{ callId: 'a', type: 'result', output: 'x' }], context: undefined })
    expect(later.log).toEqual([])
    expect(later.provider.requests[0].messages.at(-1)!.content).toMatch(/valid JSON/)

    const asking = host([[...ask('a', 'pay'), ...ask('b', 'pay'), end], [end]], { authorize: () => 'ask' })
    const { state } = suspended(await asking.ai.run(input))
    await asking.ai.run({
      state,
      decisions: [
        { callId: 'a', type: 'approve' },
        { callId: 'b', type: 'reject' },
      ],
      context: undefined,
    })
    const again = host([[end]])
    await again.ai.run({ state: running(asking.saved), decisions: [{ callId: 'a', type: 'result', output: 'x' }], context: undefined })
    expect(again.log).toEqual([])
    expect(again.provider.requests[0].messages.at(-1)!.content).toMatch(/the user refused/)
  })
})

describe('a turn that broke off, when the user asks something else', () => {
  it('leaves a conversation with what was done, what is unknown and what did not run', async () => {
    const { state } = await broken()
    const before = structuredClone(state)
    const messages = conversationOf(state)
    expect(messages.slice(2).map(({ content }) => content)).toEqual([
      expect.stringMatching(/not known whether pay took effect/),
      expect.stringMatching(/not executed.*find/),
      expect.stringMatching(/not executed.*pay/),
    ])
    expect(state).toEqual(before)
    const { ai, log } = host([[text('ok'), end]])
    expect((await ai.run({ messages: [...messages, { role: 'user', content: 'And now?' }], context: undefined })).type).toBe('done')
    expect(log).toEqual([])
  })

  it('needs nothing added when every tool had finished, and refuses a broken state', async () => {
    const { ai, saved } = host([[...ask('a', 'pay'), end], [end]])
    await ai.run(input)
    expect(conversationOf(saved.at(-1)!).map(({ content }) => content)).toEqual(['Pay it', '', 'pay a ok'])
    expect(() => conversationOf({ ...saved[0], schemaVersion: 2 as 1 })).toThrow(TypeError)
  })
})

describe('the operation key', () => {
  it('fits a header, and differs between calls and between turns', async () => {
    const { ai, metas } = host([[...ask('a', 'pay'), ...ask('b', 'pay'), end], [end], [...ask('a', 'pay'), end], [end]])
    await ai.run(input)
    await ai.run(input)
    expect(new Set(metas.map(({ operationKey }) => operationKey)).size).toBe(3)
    for (const { operationKey } of metas) expect(operationKey).toMatch(/^[0-9a-f]{64}$/)
  })

  it('is the same before and after an approval, without onCheckpoint too', async () => {
    const { ai, metas } = host([[...ask('a', 'pay'), end], [end]], { authorize: () => 'ask', onCheckpoint: undefined })
    const { state, pending } = suspended(await ai.run(input))
    await ai.run({ state, decisions: [{ callId: 'a', type: 'approve' }], context: undefined })
    expect(metas).toEqual([{ callId: 'a', operationKey: pending[0].operationKey }])
  })
})

it('finds out after the process was killed between the write and its result', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'turnweave-kill-'))
  try {
    const ledger = join(dir, 'ledger'),
      store = join(dir, 'state.json')
    const child = spawn(process.execPath, [fileURLToPath(new URL('killed.mjs', import.meta.url)), ledger, store], {
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    let errors = ''
    child.stderr.setEncoding('utf8').on('data', chunk => {
      errors += chunk
    })
    const signal = await new Promise(resolve => child.once('close', (_code, signal) => resolve(signal)))
    expect(signal, errors).toBe('SIGKILL')
    expect(existsSync(ledger)).toBe(true)

    const [written] = readFileSync(ledger, 'utf8').trim().split('\n')
    const state: RunState = JSON.parse(readFileSync(store, 'utf8'))
    const pay: Tool<undefined> = {
      name: 'pay',
      description: '',
      effect: 'write',
      inputSchema,
      execute: async (_input, _ctx, _signal, { operationKey }) => {
        appendFileSync(ledger, `${operationKey}\n`)
        return 'paid'
      },
    }
    const ai = createGateway({ model: 'm', provider: new ScriptedProvider([[text('ok'), end]]), tools: [pay], authorize: () => 'allow' })
    const { pending, state: next } = suspended(await ai.run({ state, decisions: [], context: undefined }))
    // The backend finds the write by the key.
    expect(pending).toMatchObject([{ id: 'a', reason: 'unknown-outcome', operationKey: written }])
    expect((await ai.run({ state: next, decisions: [{ callId: 'a', type: 'result', output: 'paid' }], context: undefined })).type).toBe('done')
    expect(readFileSync(ledger, 'utf8')).toBe(`${written}\n`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 20_000)
