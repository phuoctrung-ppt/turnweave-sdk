import { describe, expect, it } from 'vitest'
import { BudgetExceededError, UsageBudget, formatCost } from './budget.js'

const price = { inputUsdPerMillion: 2, outputUsdPerMillion: 4 }

describe('UsageBudget', () => {
  it('counts cached tokens in total input and charges each cache component exactly once', () => {
    const budget = new UsageBudget()
    const attempt = budget.startRequest({
      ...price,
      cacheReadUsdPerMillion: 0.5,
      cacheWriteUsdPerMillion: 3,
    })
    attempt.recordUsage({ inputTokens: 100, cacheReadInputTokens: 60, cacheWriteInputTokens: 10, outputTokens: 5 })
    attempt.recordUsage({ inputTokens: 100, cacheReadInputTokens: 60, cacheWriteInputTokens: 10, outputTokens: 5 })
    attempt.finish()

    expect(budget.snapshot()).toMatchObject({ inputTokens: 100, outputTokens: 5, totalTokens: 105 })
    expect(budget.snapshot().costUsd).toBeCloseTo(0.00014)
  })

  it('reports cost unknown when cache usage has no matching cache price', () => {
    const budget = new UsageBudget()
    const attempt = budget.startRequest(price)
    attempt.recordUsage({ inputTokens: 100, cacheReadInputTokens: 60, outputTokens: 5 })
    attempt.finish()

    expect(budget.snapshot().costUsd).toBe('unknown')
  })

  it('rejects cache usage that exceeds total input or decreases between cumulative snapshots', () => {
    const budget = new UsageBudget()
    const attempt = budget.startRequest({ ...price, cacheReadUsdPerMillion: 1 })
    attempt.recordUsage({ inputTokens: 100, cacheReadInputTokens: 60, outputTokens: 5 })

    expect(() => attempt.recordUsage({ inputTokens: 100, cacheReadInputTokens: 101 })).toThrow()
    expect(() => attempt.recordUsage({ inputTokens: 100, cacheReadInputTokens: 50 })).toThrow()
    expect(budget.snapshot().totalTokens).toBe(105)
  })

  it('adds parent and child usage and charges cumulative snapshots only once', () => {
    const budget = new UsageBudget()
    const parent = budget.startRequest(price)
    const child = budget.startRequest(price)
    parent.recordUsage({ inputTokens: 100, outputTokens: 20 })
    parent.recordUsage({ inputTokens: 100, outputTokens: 30 })
    child.recordUsage({ inputTokens: 50, outputTokens: 10 })
    parent.finish()
    child.finish()
    expect(budget.snapshot()).toMatchObject({ requests: 2, inputTokens: 150, outputTokens: 40, totalTokens: 190 })
    expect(budget.snapshot().costUsd).toBeCloseTo(0.00046)
  })

  it.each([
    [{ maxRequests: 1 }, { inputTokens: 1, outputTokens: 1 }, 'requests'],
    [{ maxTokens: 10 }, { inputTokens: 7, outputTokens: 3 }, 'tokens'],
    [{ maxCostUsd: 0.00002 }, { inputTokens: 10, outputTokens: 0 }, 'cost'],
  ])('blocks the next request at the exact limit: %j', (limits, usage, reason) => {
    const budget = new UsageBudget(limits)
    const attempt = budget.startRequest(price)
    attempt.recordUsage(usage)
    attempt.finish()
    expect(() => budget.startRequest(price)).toThrow(BudgetExceededError)
    expect(() => budget.startRequest(price)).toThrow(expect.objectContaining({ reason }))
    expect(budget.snapshot().requests).toBe(1)
  })

  it('reserves request slots synchronously for concurrent callers', () => {
    const budget = new UsageBudget({ maxRequests: 1 })
    budget.startRequest(price)
    expect(() => budget.startRequest(price)).toThrow(BudgetExceededError)
  })

  it('displays unknown rather than zero for unavailable pricing', () => {
    const budget = new UsageBudget()
    const attempt = budget.startRequest()
    attempt.recordUsage({ inputTokens: 100, outputTokens: 30 })
    attempt.finish()
    expect(budget.snapshot().costUsd).toBe('unknown')
    expect(formatCost(budget.snapshot().costUsd)).toBe('unknown')
    expect(formatCost(0)).toBe('$0.000000')
  })

  it('rejects an unknown price before sending when a cost cap is configured', () => {
    const budget = new UsageBudget({ maxCostUsd: 1 })
    expect(() => budget.startRequest()).toThrow(expect.objectContaining({ reason: 'unknown_price' }))
    expect(budget.snapshot().requests).toBe(0)
  })

  it('does not treat missing usage as free under a token or cost cap', () => {
    for (const limits of [{ maxTokens: 100 }, { maxCostUsd: 1 }]) {
      const budget = new UsageBudget(limits)
      budget.startRequest(price).finish()
      expect(budget.snapshot()).toMatchObject({ costUsd: 'unknown', usageIncomplete: true })
      expect(() => budget.startRequest(price)).toThrow(expect.objectContaining({ reason: 'unknown_usage' }))
    }
  })

  it('rejects invalid usage without corrupting previous totals', () => {
    const budget = new UsageBudget()
    const attempt = budget.startRequest(price)
    attempt.recordUsage({ inputTokens: 5, outputTokens: 2 })
    for (const usage of [{ inputTokens: -1 }, { outputTokens: NaN }, { inputTokens: 4 }, { inputTokens: 6, outputTokens: -1 }]) {
      expect(() => attempt.recordUsage(usage)).toThrow()
      expect(budget.snapshot().totalTokens).toBe(7)
    }
    attempt.finish()
    attempt.finish()
    expect(() => attempt.recordUsage({ outputTokens: 3 })).toThrow()
    expect(budget.snapshot().totalTokens).toBe(7)
  })

  it.each([{ maxRequests: -1 }, { maxTokens: 0.5 }, { maxCostUsd: NaN }, { maxRequests: Infinity }])(
    'rejects invalid limits: %j', limits => expect(() => new UsageBudget(limits)).toThrow(),
  )
})
