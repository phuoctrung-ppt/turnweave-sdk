import { REASONING_PROTOCOLS, type ReasoningLevel } from '../config/schema.js'
import { ProviderError, type ModelEvent, type ModelRequest, type ProviderAdapter, type ReasoningEffort } from '../contracts/model.js'
import { PROVIDER_MESSAGES as MSG } from '../messages/providers.js'
import type { ProviderEntry } from './factory.js'

/** Keelson's level names on the effort scale the APIs share. */
const WIRE: Record<Exclude<ReasoningLevel, 'off'>, ReasoningEffort> = { low: 'low', medium: 'medium', high: 'high', max: 'xhigh', xmax: 'max' }
const SCALE: readonly ReasoningEffort[] = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const MODELS_TIMEOUT_MS = 3000
const CHAT_PATH = /\/chat\/completions$/

export interface ReasoningStatus {
  level: ReasoningLevel
  /** The value requests carry; absent when nothing is sent. */
  sent?: ReasoningEffort
  /** Why nothing is sent although the level is not `off`. */
  reason?: 'protocol' | 'unsupported' | 'refused'
}

/**
 * Decides which reasoning level each request carries. One instance per session,
 * shared by the main agent and its subagents, so what one learns helps the others.
 */
export class ReasoningControl {
  private chosen?: ReasoningLevel
  /** Levels each model supports, by endpoint and model; only models the provider describes. */
  private readonly supported = new Map<string, readonly ReasoningEffort[]>()
  private readonly refused = new Set<string>()
  private readonly lists = new Map<string, Promise<void>>()
  private readonly served = new Map<string, string>()
  private readonly lowered = new Set<string>()

  constructor(private readonly options: { level: ReasoningLevel; notify(message: string): void }) {}

  /** Session choice; wins over the configured levels. */
  setLevel(level: ReasoningLevel): void { this.chosen = level }

  status(entry: ProviderEntry, model: string): ReasoningStatus {
    const level = this.chosen ?? entry.reasoning ?? this.options.level
    if (level === 'off') return { level }
    if (!(REASONING_PROTOCOLS as readonly string[]).includes(entry.type)) return { level, reason: 'protocol' }
    const key = modelKey(entry.endpoint, model)
    if (this.refused.has(key)) return { level, reason: 'refused' }
    const supported = this.supported.get(key)
    if (!supported) return { level, sent: WIRE[level] }
    const sent = SCALE.slice(0, SCALE.indexOf(WIRE[level]) + 1).filter(effort => supported.includes(effort)).at(-1)
    return sent ? { level, sent } : { level, reason: 'unsupported' }
  }

  wrap(entry: ProviderEntry, adapter: ProviderAdapter): ProviderAdapter {
    return { stream: (request, signal) => this.stream(entry, adapter, request, signal) }
  }

  /** Reads which levels the provider's models support, once per endpoint. Failures leave them unknown. */
  loadModels(entry: ProviderEntry): Promise<void> {
    if (entry.type !== 'chat-completions') return Promise.resolve()
    const url = new URL(entry.endpoint)
    // Only this exact shape has a well-known sibling list; no other path is guessed.
    if (!CHAT_PATH.test(url.pathname)) return Promise.resolve()
    url.pathname = url.pathname.replace(CHAT_PATH, '/models')
    let list = this.lists.get(entry.endpoint)
    if (!list) this.lists.set(entry.endpoint, list = this.readModels(url, entry).catch(() => {}))
    return list
  }

  private async readModels(url: URL, entry: ProviderEntry): Promise<void> {
    const response = await fetch(url, {
      // A redirect could carry the key to another server.
      redirect: 'error',
      signal: AbortSignal.timeout(MODELS_TIMEOUT_MS),
      headers: { Accept: 'application/json', ...(entry.apiKey !== undefined && { Authorization: `Bearer ${entry.apiKey}` }) },
    })
    if (!response.ok) { await response.body?.cancel(); return }
    const body: unknown = await response.json()
    if (!isObject(body) || !Array.isArray(body.data)) return
    for (const model of body.data) {
      if (!isObject(model) || typeof model.id !== 'string' || !isObject(model.capabilities)) continue
      const { reasoning, effort_tiers: tiers } = model.capabilities
      if (reasoning === false) this.supported.set(modelKey(entry.endpoint, model.id), [])
      else if (Array.isArray(tiers)) this.supported.set(modelKey(entry.endpoint, model.id), SCALE.filter(effort => tiers.includes(effort)))
    }
  }

  private async *stream(entry: ProviderEntry, adapter: ProviderAdapter, request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelEvent> {
    const { level, sent } = this.status(entry, request.model)
    const key = modelKey(entry.endpoint, request.model)
    if (!sent) { yield* this.watch(key, adapter.stream(request, signal)); return }
    if (level !== 'off' && sent !== WIRE[level] && !this.lowered.has(`${key} ${level}`)) {
      this.lowered.add(`${key} ${level}`)
      this.options.notify(MSG.reasoningLowered(level, sent))
    }
    let delivered = false
    let refusal: ProviderError
    try {
      for await (const event of this.watch(key, adapter.stream({ ...request, reasoningEffort: sent }, signal))) { delivered = true; yield event }
      return
    } catch (error) {
      if (delivered || signal.aborted || !(error instanceof ProviderError) || (error.status !== 400 && error.status !== 422)) throw error
      refusal = error
    }
    // The level may be what the server refused: the same request without it tells.
    try {
      for await (const event of this.watch(key, adapter.stream(request, signal))) {
        if (!delivered) {
          delivered = true
          if (!this.refused.has(key)) {
            this.refused.add(key)
            this.options.notify(MSG.reasoningRefused)
          }
        }
        yield event
      }
    } catch (error) {
      throw delivered || signal.aborted ? error : refusal
    }
  }

  /** Says when a gateway starts answering with another model than before. */
  private async *watch(key: string, events: AsyncIterable<ModelEvent>): AsyncIterable<ModelEvent> {
    for await (const event of events) {
      if (event.type === 'end' && event.servedModel) {
        const before = this.served.get(key)
        this.served.set(key, event.servedModel)
        if (before && before !== event.servedModel) this.options.notify(MSG.answeredBy(event.servedModel))
      }
      yield event
    }
  }
}

function modelKey(endpoint: string, model: string): string { return `${endpoint} ${model}` }

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
