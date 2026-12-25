import { PROVIDER_MESSAGES as MSG } from '../messages/providers.js'
import type { ProviderAdapter } from '../contracts/model.js'
import { ConfigError, OLLAMA_PROVIDER_ID, type ProviderConfig, type ReasoningLevel } from '../config/schema.js'
import { AnthropicAdapter } from './anthropic.js'
import { ChatCompletionsAdapter } from './chat-completions.js'
import { GeminiAdapter } from './gemini.js'
import { OllamaAdapter } from './ollama.js'
import { OpenAIResponsesAdapter } from './openai-responses.js'

const DEFAULT_ANTHROPIC_MAX_TOKENS = 4096

export interface ProviderEntry {
  id: string
  type: ProviderConfig['type'] | 'ollama'
  endpoint: string
  model: string
  apiKey?: string
  maxTokens?: number
  reasoning?: ReasoningLevel
  vision?: boolean
  pricing?: ProviderConfig['pricing']
}

export interface CatalogSettings {
  ollama: { host: string; model: string; pricing?: ProviderConfig['pricing'] }
  providers: Record<string, ProviderConfig>
}

export function catalogEntries(settings: CatalogSettings): ProviderEntry[] {
  return [
    { id: OLLAMA_PROVIDER_ID, type: 'ollama', endpoint: settings.ollama.host, model: settings.ollama.model, pricing: settings.ollama.pricing },
    ...Object.entries(settings.providers).map(([id, config]) => ({ id, ...config })),
  ]
}

export function createAdapter(entry: ProviderEntry): ProviderAdapter {
  const options = { endpoint: entry.endpoint, apiKey: entry.apiKey }
  switch (entry.type) {
    case 'ollama':
      return new OllamaAdapter({ host: entry.endpoint })
    case 'openai-responses':
      return new OpenAIResponsesAdapter(options)
    case 'anthropic':
      return new AnthropicAdapter({ ...options, maxTokens: entry.maxTokens ?? DEFAULT_ANTHROPIC_MAX_TOKENS })
    case 'gemini':
      return new GeminiAdapter(options)
    case 'chat-completions':
      return new ChatCompletionsAdapter(options)
    default:
      throw new ConfigError(MSG.unsupportedProviderType(String((entry as { type: unknown }).type)))
  }
}

/** Only check that a credential exists; never return the key value. */
export function checkCredential(entry: ProviderEntry): { ok: boolean; detail: string } {
  if (entry.apiKey === undefined) return { ok: true, detail: MSG.noApiKeyRequired }
  if (typeof entry.apiKey !== 'string' || !entry.apiKey.trim()) return { ok: false, detail: MSG.emptyApiKey }
  return { ok: true, detail: MSG.apiKeyFromUserConfig }
}
