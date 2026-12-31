import type { ProviderAdapter } from '../contracts/model.ts'
import { ConfigError } from '../config/schema.ts'
import { check } from '../config/limits.ts'
import { PROVIDER_MESSAGES as MSG } from '../messages/providers.ts'
import type { Capabilities } from './bounded.ts'

export interface ModelInfo {
  /** The name that the provider knows the model by. */
  id: string
  /** For a list to choose from. */
  name?: string
  /** What the model takes, for `boundedProvider`. */
  capabilities?: Capabilities
  /** In tokens. About 80% of it suits `compaction.maxInputTokens`. */
  contextWindow?: number
}

/** One service with one adapter, and thus one address and key, for all of its models. */
export interface ProviderDefinition {
  id: string
  name?: string
  adapter: ProviderAdapter
  /** At least one. A string is short for `{ id }`. */
  models: readonly (string | ModelInfo)[]
  /** Default: the first of `models`. */
  defaultModel?: string
}

/** What to save for a user or a conversation. */
export interface ModelChoice {
  provider: string
  model: string
}

/** Safe to show: it holds no adapter, and so no key. */
export interface ProviderInfo {
  id: string
  name?: string
  models: ModelInfo[]
  defaultModel: string
}

export interface SelectedModel {
  /** `model` and `provider` are what `createGateway` takes. */
  model: string
  provider: ProviderAdapter
  info: ModelInfo
  choice: ModelChoice
}

export interface ModelCatalog {
  list(): ProviderInfo[]
  /**
   * Without `model` it is the default one of the provider. Throws a `ConfigError` for a provider or model that is not in the catalog, and
   * never takes another in its place.
   */
  select(choice: Omit<ModelChoice, 'model'> & Partial<ModelChoice>): SelectedModel
}

/** Several providers with several models each. It does not remember a selection: that belongs to the user or conversation, so the host keeps it. */
export function createModelCatalog(providers: readonly ProviderDefinition[]): ModelCatalog {
  const entries = new Map<string, { adapter: ProviderAdapter; info: ProviderInfo }>()
  for (const { id, name, adapter, models, defaultModel } of providers) {
    if (!isId(id) || entries.has(id)) throw new ConfigError(MSG.invalidProviderId)
    if (!models.length) throw new ConfigError(MSG.noModels(id))
    const infos: ModelInfo[] = []
    for (const model of models) {
      const info = typeof model === 'string' ? { id: model } : structuredClone(model)
      if (!isId(info.id) || infos.some(other => other.id === info.id)) throw new ConfigError(MSG.invalidModelId)
      if (info.contextWindow !== undefined) check('contextWindow', info.contextWindow, 1)
      infos.push(info)
    }
    const first = defaultModel ?? infos[0].id
    if (!infos.some(info => info.id === first)) throw new ConfigError(MSG.modelNotRegistered)
    entries.set(id, { adapter, info: { id, ...(name !== undefined && { name }), models: infos, defaultModel: first } })
  }

  return {
    list: () => [...entries.values()].map(({ info }) => structuredClone(info)),
    select(choice) {
      const entry = entries.get(choice.provider)
      if (!entry) throw new ConfigError(MSG.providerNotRegistered)
      const model = choice.model ?? entry.info.defaultModel
      const info = entry.info.models.find(({ id }) => id === model)
      if (!info) throw new ConfigError(MSG.modelNotRegistered)
      return { model, provider: entry.adapter, info: structuredClone(info), choice: { provider: choice.provider, model } }
    },
  }
}

const isId = (id: unknown) => typeof id === 'string' && id.trim() !== ''
