import { lifecycleControlEvents } from '../test-utils/lifecycle.test-support.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Agent } from '../agent/core.js'
import { ProviderError, type ModelEvent, type ModelRequest, type ProviderAdapter } from '../contracts/model.js'
import { type AgentEvent } from '../agent/events.js'
import { ProviderRegistry } from './registry.js'
import { ProviderRouter, type RouterOptions } from './router.js'
import { UsageBudget } from './budget.js'

const input: ModelRequest = { model: 'caller-model', messages: [{ role: 'user', content: 'hello' }], tools: [] }
const primary = { providerId: 'primary', model: 'exact-primary', purpose: 'chat' as const }
const secondary = { providerId: 'secondary', model: 'exact-secondary', purpose: 'chat' as const }
const usage: ModelEvent = { type: 'usage', usage: { inputTokens: 3, outputTokens: 2 } }
const ok: ModelEvent[] = [{ type: 'text-delta', text: 'ok' }, usage, { type: 'end' }]
const failure = () => new ProviderError('server', '503', true)

class ScriptedProvider implements ProviderAdapter {
  requests: ModelRequest[] = []
  constructor(private turns: (ModelEvent | Error)[][] = [ok]) {}
  async *stream(request: ModelRequest): AsyncIterable<ModelEvent> {
    const control = lifecycleControlEvents(request); if (control) { yield* control; return }

    this.requests.push(structuredClone(request))
    for (const event of this.turns[Math.min(this.requests.length - 1, this.turns.length - 1)]) {
      if (event instanceof Error) throw event
      yield event
    }
  }
}

function setup(a = new ScriptedProvider(), b = new ScriptedProvider(), options: Partial<RouterOptions> = {}, toolCalling: boolean | 'unknown' = true) {
  const registry = new ProviderRegistry()
  for (const [id, adapter] of [['primary', a], ['secondary', b]] as const) {
    registry.register({ id, endpoint: `https://${id}.example/infer`, createAdapter: () => adapter,
      models: [{ id: `exact-${id}`, capabilities: { toolCalling }, pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } }],
    })
  }
  const budget = options.budget ?? new UsageBudget()
  const router = new ProviderRouter(registry, {
    budget, roles: { chat: primary, worker: { ...secondary, purpose: 'tools' } },
    isEndpointAllowed: () => true, retry: { maxRetries: 0, delayMs: 0 }, ...options,
  })
  return { router, budget, a, b }
}

async function collect(adapter: ProviderAdapter, request = input, signal = new AbortController().signal) {
  const events: ModelEvent[] = []
  for await (const event of adapter.stream(request, signal)) events.push(event)
  return events
}

afterEach(() => vi.useRealTimers())

describe('ProviderRouter', () => {
  it('chooses exact provider/model for each role without probing or mutating caller input', async () => {
    const { router, a, b } = setup()
    expect(await collect(router.forRole('chat'))).toEqual(ok)
    await collect(router.forRole('worker'))
    expect(a.requests[0].model).toBe('exact-primary')
    expect(b.requests[0].model).toBe('exact-secondary')
    expect(input.model).toBe('caller-model')
    expect(() => router.forRole('missing')).toThrow()
  })

  it.each([false, 'unknown'] as const)('allows only chat when tool capability is %s', async toolCalling => {
    const { router, a, b } = setup(undefined, undefined, {}, toolCalling)
    await collect(router.forRole('chat'))
    await expect(collect(router.forRole('worker'))).rejects.toMatchObject({ code: 'capability' })
    await expect(collect(router.forRole('chat'), { ...input, tools: [{ name: 'write_file', description: '', inputSchema: {} }] }))
      .rejects.toMatchObject({ code: 'capability' })
    await expect(collect(router.forRole('chat'), { ...input, messages: [{ role: 'tool', toolCallId: 'done', toolName: 'write_file', content: 'ok' }] }))
      .rejects.toMatchObject({ code: 'capability' })
    expect(a.requests).toHaveLength(1)
    expect(b.requests).toHaveLength(0)
  })

  it.each([false, 'unknown'] as const)('rejects unexpected tool output when tool capability is %s', async toolCalling => {
    const { router, a, b } = setup(new ScriptedProvider([[
      { type: 'tool-call-delta', id: 'unexpected', name: 'write_file', argumentsDelta: '{}' }, { type: 'end' },
    ]]), undefined, {
      retry: { maxRetries: 1, delayMs: 0 }, fallbackEnabled: true, fallbacks: { chat: [secondary] },
    }, toolCalling)
    const events: ModelEvent[] = []
    await expect((async () => {
      for await (const event of router.forRole('chat').stream(input, new AbortController().signal)) events.push(event)
    })()).rejects.toMatchObject({ code: 'capability' })
    expect(events).toEqual([])
    expect(a.requests).toHaveLength(1)
    expect(b.requests).toHaveLength(0)
  })

  it('keeps fallback off by default even with configured fallback targets', async () => {
    const { router, a, b } = setup(new ScriptedProvider([[failure()]]), undefined, { fallbacks: { chat: [secondary] } })
    await expect(collect(router.forRole('chat'))).rejects.toMatchObject({ code: 'server' })
    expect(a.requests).toHaveLength(1)
    expect(b.requests).toHaveLength(0)
  })

  it('uses only an explicitly enabled and authorized fallback', async () => {
    const seen: string[] = []
    const { router, b } = setup(new ScriptedProvider([[failure()]]), undefined, {
      fallbackEnabled: true, fallbacks: { chat: [secondary] },
      isEndpointAllowed: url => { seen.push(url); return true },
    })
    expect(await collect(router.forRole('chat'))).toEqual(ok)
    expect(seen).toEqual(['https://primary.example/infer', 'https://secondary.example/infer'])
    expect(b.requests[0].model).toBe('exact-secondary')
  })

  it('rejects an unauthorized fallback before it receives any history', async () => {
    const { router, b } = setup(new ScriptedProvider([[failure()]]), undefined, {
      fallbackEnabled: true, fallbacks: { chat: [secondary] },
      isEndpointAllowed: url => url === 'https://primary.example/infer',
    })
    await expect(collect(router.forRole('chat'))).rejects.toMatchObject({ code: 'endpoint_not_allowed' })
    expect(b.requests).toHaveLength(0)
  })

  it.each(['rate_limit', 'auth', 'model_not_found', 'invalid_stream', 'unknown'] as const)(
    'never switches providers for %s even if marked retryable', async code => {
      const { router, a, b } = setup(new ScriptedProvider([[new ProviderError(code, 'quota/auth failure', true)]]), undefined, {
        fallbackEnabled: true, fallbacks: { chat: [secondary] }, retry: { maxRetries: 1, delayMs: 0 },
      })
      await expect(collect(router.forRole('chat'))).rejects.toMatchObject({ code })
      expect(a.requests).toHaveLength(code === 'rate_limit' ? 2 : 1)
      expect(b.requests).toHaveLength(0)
    },
  )

  it('retries only the failed model request within a finite bound and counts every attempt', async () => {
    const { router, a, budget } = setup(new ScriptedProvider([[failure()]]), undefined, { retry: { maxRetries: 2, delayMs: 0 } })
    await expect(collect(router.forRole('chat'))).rejects.toMatchObject({ code: 'server' })
    expect(a.requests).toHaveLength(3)
    expect(budget.snapshot().requests).toBe(3)
  })

  it.each([
    { type: 'text-delta', text: 'partial' },
    { type: 'tool-call-delta', id: 'call-1', name: 'write_file', argumentsDelta: '{' },
    usage,
  ] as ModelEvent[])('never retries/falls back after forwarding %j', async event => {
    const { router, a, b } = setup(new ScriptedProvider([[event, failure()]]), undefined, {
      retry: { maxRetries: 2, delayMs: 0 }, fallbackEnabled: true, fallbacks: { chat: [secondary] },
    })
    const received: ModelEvent[] = []
    await expect((async () => {
      for await (const item of router.forRole('chat').stream(input, new AbortController().signal)) received.push(item)
    })()).rejects.toMatchObject({ code: 'server' })
    expect(received).toEqual([event])
    expect(a.requests).toHaveLength(1)
    expect(b.requests).toHaveLength(0)
  })

  it('does not replay a completed write when the following model request retries', async () => {
    const root = await mkdtemp(join(tmpdir(), 't08-write-'))
    try {
      await writeFile(join(root, 'check.test.cjs'), "require('node:test')('write once', () => require('node:assert/strict').equal(require('node:fs').readFileSync('result.txt', 'utf8'), 'once'))")
      const a = new ScriptedProvider([
        [{ type: 'tool-call-delta', id: 'write-1', name: 'write_file', argumentsDelta: '{"path":"result.txt","content":"once"}' }, usage, { type: 'end' }],
        [failure()], [{ type: 'tool-call-delta', id: 'validate-write', name: 'run_command', argumentsDelta: JSON.stringify({ command: 'node --test check.test.cjs' }) }, { type: 'end' }], ok,
      ])
      const { router } = setup(a, undefined, {
        roles: { agent: { ...primary, purpose: 'tools' } }, retry: { maxRetries: 1, delayMs: 0 },
      })
      const events: AgentEvent[] = []
      let approvals = 0
      const agent = new Agent(router.forRole('agent'), { model: 'ignored', workspaceRoot: root,
        approveToolCall: async () => { approvals++; return true }, onEvent: event => events.push(event),
      })
      const result = await agent.chat('write once')
      expect(await readFile(join(root, 'result.txt'), 'utf8')).toBe('once')
      expect(approvals).toBe(2)
      expect(result.toolCallCount).toBe(2)
      expect(events.filter(e => e.type === 'tool-result')).toHaveLength(2)
      expect(a.requests).toHaveLength(4)
      expect(a.requests[2].messages).toEqual(a.requests[1].messages)
      expect(a.requests[2].messages.find(m => m.role === 'tool')).toMatchObject({ toolCallId: 'write-1' })
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it('aggregates parent and child roles into one budget and blocks the next call', async () => {
    const { router, a, b, budget } = setup(undefined, undefined, { budget: new UsageBudget({ maxTokens: 10 }) })
    await collect(router.forRole('chat'))
    await collect(router.forRole('worker'))
    expect(budget.snapshot()).toMatchObject({ requests: 2, inputTokens: 6, outputTokens: 4, totalTokens: 10 })
    await expect(collect(router.forRole('chat'))).rejects.toMatchObject({ reason: 'tokens' })
    expect(a.requests).toHaveLength(1)
    expect(b.requests).toHaveLength(1)
  })

  it('rechecks request budget before retry or fallback', async () => {
    const { router, a, b } = setup(new ScriptedProvider([[failure()]]), undefined, {
      budget: new UsageBudget({ maxRequests: 1 }), retry: { maxRetries: 1, delayMs: 0 },
      fallbackEnabled: true, fallbacks: { chat: [secondary] },
    })
    await expect(collect(router.forRole('chat'))).rejects.toMatchObject({ reason: 'requests' })
    expect(a.requests).toHaveLength(1)
    expect(b.requests).toHaveLength(0)
  })

  it.each([
    new ProviderError('unavailable', 'connection lost after usage snapshot', true),
    { type: 'usage', usage: { inputTokens: -1, outputTokens: 1 } },
  ] as (Error | ModelEvent)[])('treats usage before an incomplete stream as incomplete accounting (%#)', async ending => {
    const { router, a, budget } = setup(new ScriptedProvider([[usage, ending]]), undefined, {
      budget: new UsageBudget({ maxTokens: 100 }),
    })
    await expect(collect(router.forRole('chat'))).rejects.toBeInstanceOf(ProviderError)
    expect(budget.snapshot()).toMatchObject({ totalTokens: 5, costUsd: 'unknown', usageIncomplete: true })
    await expect(collect(router.forRole('chat'))).rejects.toMatchObject({ reason: 'unknown_usage' })
    expect(a.requests).toHaveLength(1)
  })

  it('marks usage incomplete when the consumer stops before end', async () => {
    const { router, a, budget } = setup(new ScriptedProvider([[usage, { type: 'end' }]]), undefined, {
      budget: new UsageBudget({ maxTokens: 100 }),
    })
    for await (const event of router.forRole('chat').stream(input, new AbortController().signal)) {
      expect(event).toEqual(usage)
      break
    }
    expect(budget.snapshot()).toMatchObject({ costUsd: 'unknown', usageIncomplete: true })
    await expect(collect(router.forRole('chat'))).rejects.toMatchObject({ reason: 'unknown_usage' })
    expect(a.requests).toHaveLength(1)
  })

  it('marks usage incomplete when aborted after a cumulative snapshot', async () => {
    const { router, budget } = setup(new ScriptedProvider([[usage, { type: 'end' }]]), undefined, {
      budget: new UsageBudget({ maxCostUsd: 1 }),
    })
    const controller = new AbortController()
    await expect((async () => {
      for await (const _event of router.forRole('chat').stream(input, controller.signal)) controller.abort()
    })()).rejects.toMatchObject({ name: 'AbortError' })
    expect(budget.snapshot()).toMatchObject({ costUsd: 'unknown', usageIncomplete: true })
    await expect(collect(router.forRole('chat'))).rejects.toMatchObject({ reason: 'unknown_usage' })
  })

  it('rejects a stream without end instead of reporting success or retrying', async () => {
    const { router, a } = setup(new ScriptedProvider([[]]), undefined, { retry: { maxRetries: 1, delayMs: 0 } })
    await expect(collect(router.forRole('chat'))).rejects.toMatchObject({ code: 'invalid_stream' })
    expect(a.requests).toHaveLength(1)
  })

  it('cancels backoff without starting another request', async () => {
    vi.useFakeTimers()
    const { router, a } = setup(new ScriptedProvider([[failure()]]), undefined, { retry: { maxRetries: 2, delayMs: 1000 } })
    const controller = new AbortController()
    const run = collect(router.forRole('chat'), input, controller.signal)
    const assertion = expect(run).rejects.toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(0)
    expect(a.requests).toHaveLength(1)
    controller.abort()
    await assertion
    await vi.runAllTimersAsync()
    expect(a.requests).toHaveLength(1)
  })

  it('checks abort before each buffered event and before spending any request budget', async () => {
    const { router, budget } = setup()
    const controller = new AbortController()
    controller.abort()
    await expect(collect(router.forRole('chat'), input, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(budget.snapshot().requests).toBe(0)
    const active = new AbortController()
    const events: ModelEvent[] = []
    await expect((async () => {
      for await (const event of router.forRole('chat').stream(input, active.signal)) {
        events.push(event)
        active.abort()
      }
    })()).rejects.toMatchObject({ name: 'AbortError' })
    expect(events).toEqual([{ type: 'text-delta', text: 'ok' }])
  })

  it.each([{ maxRetries: -1, delayMs: 0 }, { maxRetries: Infinity, delayMs: 0 }, { maxRetries: 1, delayMs: NaN }])(
    'rejects unbounded or invalid retry settings: %j', retry => expect(() => setup(undefined, undefined, { retry })).toThrow(),
  )
})
