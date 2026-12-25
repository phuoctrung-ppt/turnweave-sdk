import type { ModelUsage } from '../contracts/model.js'
import { PROVIDER_MESSAGES as MSG } from '../messages/providers.js'

export interface ModelPricing {
  inputUsdPerMillion: number
  outputUsdPerMillion: number
  cacheReadUsdPerMillion?: number
  cacheWriteUsdPerMillion?: number
}

export interface BudgetLimits {
  maxRequests?: number
  maxTokens?: number
  maxCostUsd?: number
}

export class BudgetExceededError extends Error {
  constructor(readonly reason: 'requests' | 'tokens' | 'cost' | 'unknown_price' | 'unknown_usage') {
    super(MSG.budgetExceeded(reason))
    this.name = 'BudgetExceededError'
  }
}

export interface BudgetAttempt {
  /** Cumulative token counts for this attempt, not incremental deltas. */
  recordUsage(usage: ModelUsage): void
  /** Earlier snapshots are only a lower bound if the stream did not complete. */
  finish(completed?: boolean): void
}

/** Share one instance across all parent/child routers in a session. Limits gate new attempts. */
export class UsageBudget {
  private readonly limits: BudgetLimits
  private requests = 0
  private inputTokens = 0
  private outputTokens = 0
  private knownCostUsd = 0
  private unknownPrice = false
  private usageIncomplete = false

  constructor(limits: BudgetLimits = {}) {
    for (const [name, value] of Object.entries(limits)) {
      if (value !== undefined && (!Number.isFinite(value) || value < 0
        || (name !== 'maxCostUsd' && !Number.isSafeInteger(value)))) throw new RangeError(MSG.invalidBudgetLimit)
    }
    this.limits = { ...limits }
  }

  startRequest(pricing?: ModelPricing): BudgetAttempt {
    if (pricing) validatePricing(pricing)
    const limits = this.limits
    if (limits.maxRequests !== undefined && this.requests >= limits.maxRequests) throw new BudgetExceededError('requests')
    if (limits.maxTokens !== undefined && this.inputTokens + this.outputTokens >= limits.maxTokens) throw new BudgetExceededError('tokens')
    if (limits.maxCostUsd !== undefined && this.knownCostUsd >= limits.maxCostUsd) throw new BudgetExceededError('cost')
    if (this.usageIncomplete && (limits.maxTokens !== undefined || limits.maxCostUsd !== undefined)) throw new BudgetExceededError('unknown_usage')
    if (limits.maxCostUsd !== undefined && (!pricing || this.unknownPrice)) throw new BudgetExceededError('unknown_price')

    // No await between checking and reserving a request slot, including concurrent children.
    this.requests++
    if (!pricing) this.unknownPrice = true
    const price = pricing && { ...pricing }
    let input: number | undefined
    let output: number | undefined
    let cacheRead: number | undefined
    let cacheWrite: number | undefined
    let finished = false
    return {
      recordUsage: usage => {
        if (finished) throw new Error(MSG.requestBudgetFinished)
        const nextInput = usage.inputTokens ?? input
        const nextOutput = usage.outputTokens ?? output
        const nextCacheRead = usage.cacheReadInputTokens ?? cacheRead
        const nextCacheWrite = usage.cacheWriteInputTokens ?? cacheWrite
        for (const [next, previous] of [[nextInput, input], [nextOutput, output], [nextCacheRead, cacheRead], [nextCacheWrite, cacheWrite]]) {
          if (next !== undefined && (!Number.isSafeInteger(next) || next < (previous ?? 0))) throw new RangeError(MSG.usageMustBeCumulative)
        }
        const cachedTokens = (nextCacheRead ?? 0) + (nextCacheWrite ?? 0)
        if (!Number.isSafeInteger(cachedTokens) || (nextInput !== undefined && cachedTokens > nextInput)) {
          throw new RangeError(MSG.invalidStreamUsage)
        }
        const inputDelta = (nextInput ?? 0) - (input ?? 0)
        const outputDelta = (nextOutput ?? 0) - (output ?? 0)
        const cacheReadDelta = (nextCacheRead ?? 0) - (cacheRead ?? 0)
        const cacheWriteDelta = (nextCacheWrite ?? 0) - (cacheWrite ?? 0)
        const uncachedInputDelta = inputDelta - cacheReadDelta - cacheWriteDelta
        if (uncachedInputDelta < 0) throw new RangeError(MSG.invalidStreamUsage)
        const readPriceKnown = cacheReadDelta === 0 || price?.cacheReadUsdPerMillion !== undefined
        const writePriceKnown = cacheWriteDelta === 0 || price?.cacheWriteUsdPerMillion !== undefined
        if (!readPriceKnown || !writePriceKnown) this.unknownPrice = true
        const cost = price && readPriceKnown && writePriceKnown
          ? (uncachedInputDelta * price.inputUsdPerMillion
            + cacheReadDelta * (price.cacheReadUsdPerMillion ?? 0)
            + cacheWriteDelta * (price.cacheWriteUsdPerMillion ?? 0)
            + outputDelta * price.outputUsdPerMillion) / 1_000_000
          : 0
        if (!Number.isFinite(this.knownCostUsd + cost)
          || !Number.isSafeInteger(this.inputTokens + this.outputTokens + inputDelta + outputDelta)) throw new RangeError(MSG.usageOverflow)
        this.inputTokens += inputDelta
        this.outputTokens += outputDelta
        this.knownCostUsd += cost
        input = nextInput
        output = nextOutput
        cacheRead = nextCacheRead
        cacheWrite = nextCacheWrite
      },
      finish: (completed = true) => {
        if (finished) return
        finished = true
        if (!completed || input === undefined || output === undefined) this.usageIncomplete = true
      },
    }
  }

  snapshot() {
    return {
      requests: this.requests, inputTokens: this.inputTokens, outputTokens: this.outputTokens,
      totalTokens: this.inputTokens + this.outputTokens,
      costUsd: this.unknownPrice || this.usageIncomplete ? 'unknown' as const : this.knownCostUsd,
      usageIncomplete: this.usageIncomplete,
    }
  }
}

export function validatePricing(pricing: ModelPricing): void {
  for (const value of [pricing.inputUsdPerMillion, pricing.outputUsdPerMillion,
    pricing.cacheReadUsdPerMillion, pricing.cacheWriteUsdPerMillion]) {
    if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value < 0)) {
      throw new RangeError(MSG.invalidModelPrice)
    }
  }
  if (typeof pricing.inputUsdPerMillion !== 'number' || typeof pricing.outputUsdPerMillion !== 'number') {
    throw new RangeError(MSG.invalidModelPrice)
  }
}

export function formatCost(cost: number | 'unknown'): string {
  return cost === 'unknown' ? 'unknown' : `$${cost.toFixed(6)}`
}
