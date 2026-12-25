import { describe, expect, it } from 'vitest'
import { ProviderRegistry, type ProviderRegistration } from './registry.js'
import type { ProviderAdapter } from '../contracts/model.js'

const adapter: ProviderAdapter = { async *stream() { yield { type: 'end' } } }
function registration(): ProviderRegistration {
  return {
    id: 'gateway', endpoint: 'https://gateway.example/custom', createAdapter: () => adapter,
    models: [{ id: 'model-1', capabilities: { toolCalling: 'unknown' } }],
  }
}

describe('ProviderRegistry', () => {
  it('keeps discovery separate from capability probes and does not create an adapter implicitly', async () => {
    const registry = new ProviderRegistry()
    const actions: string[] = []
    registry.register({ ...registration(),
      createAdapter: () => { actions.push('adapter'); return adapter },
      discover: async () => { actions.push('discover'); return ['model-1', 'model-2'] },
      probe: async (model) => { actions.push(`probe:${model}`); return { toolCalling: true } },
    })
    expect(registry.getModel('gateway', 'model-1').capabilities.toolCalling).toBe('unknown')
    expect(actions).toEqual([])
    expect(await registry.discover('gateway', new AbortController().signal)).toEqual(['model-1', 'model-2'])
    expect(actions).toEqual(['discover'])
    expect(registry.getModel('gateway', 'model-1').capabilities.toolCalling).toBe('unknown')
    expect(() => registry.getModel('gateway', 'model-2')).toThrow()
    await registry.probe('gateway', 'model-1', new AbortController().signal)
    expect(registry.getModel('gateway', 'model-1').capabilities.toolCalling).toBe(true)
    expect(actions).toEqual(['discover', 'probe:model-1'])
  })

  it('binds adapters to the registered endpoint and isolates configuration mutations', () => {
    const registry = new ProviderRegistry()
    const config = registration()
    const endpoints: string[] = []
    config.createAdapter = url => { endpoints.push(url); return adapter }
    registry.register(config)
    config.endpoint = 'https://attacker.example/'
    config.models[0].capabilities.toolCalling = true
    registry.getModel('gateway', 'model-1').capabilities.toolCalling = true
    expect(registry.getModel('gateway', 'model-1').capabilities.toolCalling).toBe('unknown')
    expect(registry.createAdapter('gateway')).toBe(adapter)
    expect(endpoints).toEqual(['https://gateway.example/custom'])
  })

  it('rejects unknown routes and duplicate provider/model IDs', () => {
    const registry = new ProviderRegistry()
    registry.register(registration())
    expect(() => registry.register(registration())).toThrow()
    expect(() => registry.getModel('missing', 'model-1')).toThrow()
    expect(() => registry.getModel('gateway', 'missing')).toThrow()
    expect(() => new ProviderRegistry().register({ ...registration(), models: [registration().models[0], registration().models[0]] })).toThrow()
  })

  it('refuses malformed endpoint, capability, or prices at registration', () => {
    for (const config of [
      { ...registration(), endpoint: 'file:///tmp/provider' },
      { ...registration(), endpoint: 'https://user:secret@gateway.example' },
      { ...registration(), models: [{ id: 'm', capabilities: { toolCalling: 'yes' } }] },
      { ...registration(), models: [{ id: 'm', capabilities: { toolCalling: true }, pricing: { inputUsdPerMillion: -1, outputUsdPerMillion: 0 } }] },
    ]) expect(() => new ProviderRegistry().register(config as ProviderRegistration)).toThrow()
  })
})
