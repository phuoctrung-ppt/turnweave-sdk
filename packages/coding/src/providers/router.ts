import { PROVIDER_MESSAGES as MSG } from '../messages/providers.js'
import { setTimeout as delay } from 'node:timers/promises'
import { ProviderError, type ModelEvent, type ModelRequest, type ProviderAdapter } from '../contracts/model.js'
import { ConfigError } from '../config/schema.js'
import { UsageBudget } from './budget.js'
import { ProviderRegistry } from './registry.js'

export interface RouteTarget {
  providerId: string
  model: string
  purpose: 'chat' | 'tools'
}

export interface RouterOptions {
  roles: Record<string, RouteTarget>
  budget: UsageBudget
  /** Authorization supplied by trusted application policy, e.g. the workspace trust store. */
  isEndpointAllowed(endpoint: string): boolean
  retry?: { maxRetries: number; delayMs: number }
  fallbackEnabled?: boolean
  fallbacks?: Record<string, RouteTarget[]>
}

export class RoutingError extends Error {
  constructor(readonly code: 'capability' | 'endpoint_not_allowed', message: string) {
    super(message)
    this.name = 'RoutingError'
  }
}

export class ProviderRouter {
  private readonly roles: Record<string, RouteTarget>
  private readonly fallbacks: Record<string, RouteTarget[]>
  private readonly fallbackEnabled: boolean
  private readonly retry: { maxRetries: number; delayMs: number }
  private readonly budget: UsageBudget
  private readonly isEndpointAllowed: RouterOptions['isEndpointAllowed']

  constructor(private readonly registry: ProviderRegistry, options: RouterOptions) {
    this.roles = structuredClone(options.roles)
    this.fallbacks = structuredClone(options.fallbacks ?? {})
    this.fallbackEnabled = options.fallbackEnabled === true
    this.retry = { ...(options.retry ?? { maxRetries: 0, delayMs: 250 }) }
    this.budget = options.budget
    this.isEndpointAllowed = options.isEndpointAllowed
    if (!Number.isSafeInteger(this.retry.maxRetries) || this.retry.maxRetries < 0
      || !Number.isFinite(this.retry.delayMs) || this.retry.delayMs < 0 || this.retry.delayMs > 2_147_483_647) {
      throw new ConfigError(MSG.invalidRetry)
    }
    for (const target of [...Object.values(this.roles), ...Object.values(this.fallbacks).flat()]) {
      if (!['chat', 'tools'].includes(target.purpose)) throw new ConfigError(MSG.invalidRoutePurpose)
      registry.getModel(target.providerId, target.model)
    }
  }

  /** The explicit role route selects the model; request.model is not used for routing. */
  forRole(role: string): ProviderAdapter {
    if (!Object.hasOwn(this.roles, role)) throw new ConfigError(MSG.roleNotConfigured)
    return { stream: (request, signal) => this.stream(role, request, signal) }
  }

  private async *stream(role: string, request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelEvent> {
    const original = structuredClone(request)
    const targets = [this.roles[role], ...(this.fallbackEnabled && Object.hasOwn(this.fallbacks, role) ? this.fallbacks[role] : [])]
    let lastError: unknown
    for (const target of targets) {
      for (let retry = 0; retry <= this.retry.maxRetries; retry++) {
        checkAbort(signal)
        const endpoint = this.registry.endpoint(target.providerId)
        if (!this.isEndpointAllowed(endpoint)) throw new RoutingError('endpoint_not_allowed', MSG.endpointNotAllowed)
        const model = this.registry.getModel(target.providerId, target.model)
        const needsTools = this.roles[role].purpose === 'tools' || target.purpose === 'tools' || original.tools.length > 0
          || original.messages.some(message => message.role === 'tool' || (message.role === 'assistant' && !!message.toolCalls?.length))
        if (needsTools && model.capabilities.toolCalling !== true) throw new RoutingError('capability', MSG.chatOnlyModel)

        const adapter = this.registry.createAdapter(target.providerId)
        const attempt = this.budget.startRequest(model.pricing)
        let forwarded = false
        let completed = false
        try {
          for await (const event of adapter.stream({ ...structuredClone(original), model: target.model }, signal)) {
            checkAbort(signal)
            if (event.type === 'tool-call-delta' && model.capabilities.toolCalling !== true) {
              throw new RoutingError('capability', MSG.chatOnlyToolCall)
            }
            if (event.type === 'usage') {
              try { attempt.recordUsage(event.usage) } catch {
                throw new ProviderError('invalid_stream', MSG.invalidStreamUsage, false)
              }
            }
            if (event.type === 'end') completed = true
            forwarded = true
            yield event
            checkAbort(signal)
            if (event.type === 'end') return
          }
          throw new ProviderError('invalid_stream', MSG.streamEndedWithoutEnd, false)
        } catch (error) {
          checkAbort(signal)
          if (forwarded || !canRetry(error)) throw error
          lastError = error
        } finally {
          attempt.finish(completed)
        }

        if (retry < this.retry.maxRetries) {
          await delay(this.retry.delayMs, undefined, { signal })
        } else {
          // Quota/rate-limit failures never cause provider switching, even with opt-in fallback.
          if (!(lastError instanceof ProviderError) || !['server', 'unavailable'].includes(lastError.code)) throw lastError
        }
      }
    }
    throw lastError
  }
}

function canRetry(error: unknown): error is ProviderError {
  return error instanceof ProviderError && error.retryable && ['server', 'unavailable', 'rate_limit'].includes(error.code)
}

function checkAbort(signal: AbortSignal): void {
  if (signal.aborted) throw new DOMException(MSG.requestAborted, 'AbortError')
}
