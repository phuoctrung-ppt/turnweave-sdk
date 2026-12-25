import { describe, expect, it } from 'vitest'
import { ProviderError, createGateway, type GatewayOptions, type ModelEvent } from '@turnweave/gateway'
import { ScriptedProvider, call, collect, end, failure, text, type Round } from './scripted.ts'

const fails = (error: Error, ...before: ModelEvent[]): Round =>
  async function* () {
    yield* before
    throw error
  }
const overloaded = (retryAfterMs?: number) => new ProviderError('server', 'overloaded', true, { retryAfterMs })

function setup(rounds: readonly Round[], retry: GatewayOptions<undefined>['retry'] = { baseDelayMs: 1 }) {
  const provider = new ScriptedProvider(rounds)
  return { provider, stream: (signal?: AbortSignal) => createGateway({ model: 'm', provider, retry }).stream('?', undefined, signal) }
}

describe('retry', () => {
  it('asks again after a passing failure, without the host noticing', async () => {
    const { provider, stream } = setup([fails(overloaded()), fails(new ProviderError('rate_limit', 'slow down', true)), [text('ok'), end]])
    expect((await collect(stream())).map(event => event.type)).toEqual(['text-delta', 'done'])
    expect(provider.requests[2]).toEqual(provider.requests[0])
  })

  it('forgets the half of a tool call that came before the failure', async () => {
    const { provider, stream } = setup([fails(overloaded(), ...call('a', 'gone', '{"x":')), [text('ok'), end]])
    expect((await collect(stream())).at(-1)).toMatchObject({ type: 'done', text: 'ok' })
    expect(provider.requests).toHaveLength(2)
  })

  it.each<[string, ModelEvent]>([
    ['text', text('Hel')],
    ['usage', { type: 'usage', usage: { inputTokens: 1 } }],
  ])('never asks again once %s has reached the host', async (_name, event) => {
    const { provider, stream } = setup([fails(overloaded(), event), [text('Hello'), end]])
    const { seen, error } = await failure(stream())
    expect(seen).toHaveLength(1)
    expect(error.message).toBe('overloaded')
    expect(provider.requests).toHaveLength(1)
  })

  it.each([
    ['is not said to pass', new ProviderError('auth', 'bad key', false)],
    ['is no failure of the provider', new Error('bug')],
    ['asks for a longer wait than maxDelayMs', overloaded(60_000)],
  ])('gives up at once when the failure %s', async (_name, failed) => {
    const { provider, stream } = setup([fails(failed), [end]], { baseDelayMs: 1, maxDelayMs: 100 })
    expect((await failure(stream())).error).toBe(failed)
    expect(provider.requests).toHaveLength(1)
  })

  it('gives up after maxRetries, counted for each model request', async () => {
    const { provider, stream } = setup([fails(overloaded()), fails(overloaded()), [end]], { maxRetries: 1, baseDelayMs: 1 })
    expect((await failure(stream())).error.message).toBe('overloaded')
    expect(provider.requests).toHaveLength(2)
  })

  it('can be turned off', async () => {
    const { provider, stream } = setup([fails(overloaded()), [end]], false)
    await failure(stream())
    expect(provider.requests).toHaveLength(1)
  })

  it('waits as long as the provider asks', async () => {
    const { stream } = setup([fails(overloaded(40)), [end]])
    const started = performance.now()
    await collect(stream())
    expect(performance.now() - started).toBeGreaterThanOrEqual(38)
  })

  it('stops waiting when the turn is cancelled', async () => {
    const abort = new AbortController()
    const { provider, stream } = setup([fails(overloaded(5_000)), [end]])
    setTimeout(() => abort.abort(), 10)
    expect((await failure(stream(abort.signal))).error.name).toBe('AbortError')
    expect(provider.requests).toHaveLength(1)
  })
})
