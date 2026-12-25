import { describe, it, expect } from 'vitest'
import { lifecycleControlEvents } from '../test-utils/lifecycle.test-support.js'
import { Agent } from './core.js'
import { providerRetryDelay, type ProviderRetry } from './provider-retry.js'
import { ProviderError, type ModelEvent, type ModelRequest, type ProviderAdapter } from '../contracts/model.js'
import type { AgentEvent } from './events.js'

const FAST: ProviderRetry = { maxRetries: 3, baseDelayMs: 1, maxDelayMs: 5 }

/** Execution requests run `script` in order; a thrown error fails that request. */
class FlakyProvider implements ProviderAdapter {
  calls = 0
  constructor(private readonly script: Array<() => ModelEvent[]>) {}

  async *stream(request: ModelRequest, _signal: AbortSignal): AsyncIterable<ModelEvent> {
    const control = lifecycleControlEvents(request); if (control) { yield* control; return }
    const step = this.script[this.calls++] ?? (() => [{ type: 'text-delta', text: 'done' }, { type: 'end' }] as ModelEvent[])
    yield* step()
  }
}

const fail = (code: 'rate_limit' | 'server' | 'unavailable' | 'auth', retryable = true) => () => { throw new ProviderError(code, `${code} failure`, retryable) }
const answer = (text: string) => () => [{ type: 'text-delta', text }, { type: 'end' }] as ModelEvent[]

describe('provider retry', () => {
  it('retries transient provider errors and finishes the same turn', async () => {
    const events: AgentEvent[] = []
    const provider = new FlakyProvider([fail('rate_limit'), fail('server'), fail('unavailable'), answer('Xin chào')])
    const agent = new Agent(provider, { model: 'fake', providerRetry: FAST, onEvent: e => events.push(e) })

    const result = await agent.chat('hi')

    expect(result.content).toBe('Xin chào')
    expect(provider.calls).toBe(4)
    // A retried request is the same iteration, not a new one.
    expect(result.iterations).toBe(1)
    const notices = events.filter(e => e.type === 'progress' && e.message.includes('retrying'))
    expect(notices).toHaveLength(3)
  })

  it('discards text streamed before a mid-stream failure', async () => {
    const provider = new FlakyProvider([
      () => [{ type: 'text-delta', text: 'partial ' }, ...fail('server')()],
      answer('complete'),
    ])
    const agent = new Agent(provider, { model: 'fake', providerRetry: FAST })

    expect((await agent.chat('hi')).content).toBe('complete')
  })

  it('gives up after maxRetries and stays resumable', async () => {
    const provider = new FlakyProvider([fail('rate_limit'), fail('rate_limit'), fail('rate_limit'), fail('rate_limit'), answer('later')])
    const agent = new Agent(provider, { model: 'fake', providerRetry: FAST })

    await expect(agent.chat('hi')).rejects.toMatchObject({ code: 'rate_limit', retryable: true })
    expect(provider.calls).toBe(4)
    expect(agent.hasRetryableResponse()).toBe(true)
    expect((await agent.retryLastResponse()).content).toBe('later')
  })

  it('does not retry non-retryable errors', async () => {
    const provider = new FlakyProvider([fail('auth', false), answer('never')])
    const agent = new Agent(provider, { model: 'fake', providerRetry: FAST })

    await expect(agent.chat('hi')).rejects.toMatchObject({ code: 'auth' })
    expect(provider.calls).toBe(1)
  })

  it('is off unless configured', async () => {
    const provider = new FlakyProvider([fail('server'), answer('never')])
    const agent = new Agent(provider, { model: 'fake' })

    await expect(agent.chat('hi')).rejects.toMatchObject({ code: 'server' })
    expect(provider.calls).toBe(1)
  })

  it('stops waiting when the run is aborted', async () => {
    const provider = new FlakyProvider([fail('rate_limit'), answer('never')])
    const agent = new Agent(provider, { model: 'fake', providerRetry: { maxRetries: 3, baseDelayMs: 60_000, maxDelayMs: 60_000 } })
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 20)

    const started = Date.now()
    const result = await agent.chat('hi', controller.signal)

    expect(result.stopReason).toBe('aborted')
    expect(Date.now() - started).toBeLessThan(5_000)
    expect(provider.calls).toBe(1)
  })
})

describe('providerRetryDelay', () => {
  const config: ProviderRetry = { maxRetries: 5, baseDelayMs: 2_000, maxDelayMs: 60_000 }

  it('doubles from the base delay and caps at the maximum', () => {
    const error = new ProviderError('server', 'x', true)
    expect([0, 1, 2, 3, 4].map(attempt => providerRetryDelay(error, attempt, config))).toEqual([2_000, 4_000, 8_000, 16_000, 32_000])
    expect(providerRetryDelay(error, 10, { ...config, maxRetries: 20 })).toBe(60_000)
  })

  it('prefers the provider Retry-After, capped at the maximum', () => {
    expect(providerRetryDelay(new ProviderError('rate_limit', 'x', true, { retryAfterMs: 7_000 }), 0, config)).toBe(7_000)
    expect(providerRetryDelay(new ProviderError('rate_limit', 'x', true, { retryAfterMs: 600_000 }), 0, config)).toBe(60_000)
  })

  it('returns undefined when the error is not transient or retries are used up', () => {
    expect(providerRetryDelay(new ProviderError('server', 'x', true), 5, config)).toBeUndefined()
    expect(providerRetryDelay(new ProviderError('auth', 'x', false), 0, config)).toBeUndefined()
    expect(providerRetryDelay(new ProviderError('invalid_stream', 'x', true), 0, config)).toBeUndefined()
    expect(providerRetryDelay(new Error('boom'), 0, config)).toBeUndefined()
  })
})
