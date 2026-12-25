import { PROVIDER_MESSAGES as MSG } from '../messages/providers.js'
import type { ProviderAdapter } from '../contracts/model.js'
import { ConfigError } from '../config/schema.js'
import { validatePricing, type ModelPricing } from './budget.js'

export interface ModelCapabilities { toolCalling: boolean | 'unknown' }
export interface RegisteredModel {
  id: string
  capabilities: ModelCapabilities
  pricing?: ModelPricing
}

export interface ProviderRegistration {
  id: string
  endpoint: string
  /** Trusted application code must bind the adapter to this exact endpoint. */
  createAdapter(endpoint: string): ProviderAdapter
  models: RegisteredModel[]
  /** Explicit operations; neither registration nor routing runs these hooks. */
  discover?(signal: AbortSignal): Promise<string[]>
  probe?(model: string, signal: AbortSignal): Promise<ModelCapabilities>
}

export class ProviderRegistry {
  private readonly providers = new Map<string, ProviderRegistration>()

  register(config: ProviderRegistration): void {
    if (!config.id.trim() || this.providers.has(config.id)) throw new ConfigError(MSG.invalidProviderId)
    let endpoint: string
    try {
      const url = new URL(config.endpoint)
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) throw new Error()
      endpoint = url.href
    } catch { throw new ConfigError(MSG.invalidProviderEndpoint) }
    const seen = new Set<string>()
    for (const model of config.models) {
      if (!model.id.trim() || seen.has(model.id)) throw new ConfigError(MSG.invalidModelId)
      seen.add(model.id)
      validateCapabilities(model.capabilities)
      if (model.pricing) validatePricing(model.pricing)
    }
    this.providers.set(config.id, { ...config, endpoint, models: structuredClone(config.models) })
  }

  endpoint(providerId: string): string { return this.provider(providerId).endpoint }

  getModel(providerId: string, modelId: string): RegisteredModel {
    const model = this.provider(providerId).models.find(model => model.id === modelId)
    if (!model) throw new ConfigError(MSG.modelNotRegistered)
    return structuredClone(model)
  }

  createAdapter(providerId: string): ProviderAdapter {
    const provider = this.provider(providerId)
    return provider.createAdapter(provider.endpoint)
  }

  async discover(providerId: string, signal: AbortSignal): Promise<string[]> {
    signal.throwIfAborted()
    const provider = this.provider(providerId)
    const models = provider.discover ? await provider.discover(signal) : provider.models.map(model => model.id)
    signal.throwIfAborted()
    if (!Array.isArray(models) || models.some(model => typeof model !== 'string' || !model.trim())) throw new ConfigError(MSG.invalidDiscoveredModels)
    return [...new Set(models)]
  }

  async probe(providerId: string, modelId: string, signal: AbortSignal): Promise<ModelCapabilities> {
    signal.throwIfAborted()
    this.getModel(providerId, modelId)
    const provider = this.provider(providerId)
    if (!provider.probe) throw new ConfigError(MSG.missingProbe)
    const capabilities = await provider.probe(modelId, signal)
    signal.throwIfAborted()
    validateCapabilities(capabilities)
    provider.models.find(model => model.id === modelId)!.capabilities = { ...capabilities }
    return { ...capabilities }
  }

  private provider(id: string): ProviderRegistration {
    const provider = this.providers.get(id)
    if (!provider) throw new ConfigError(MSG.providerNotRegistered)
    return provider
  }
}

function validateCapabilities(capabilities: ModelCapabilities): void {
  if (!capabilities || ![true, false, 'unknown'].includes(capabilities.toolCalling)) throw new ConfigError(MSG.invalidToolCallingCapability)
}
