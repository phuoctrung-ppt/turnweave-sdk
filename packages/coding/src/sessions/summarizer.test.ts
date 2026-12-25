import { describe, expect, it, vi } from 'vitest'
import type { WorkingSummary } from './summary.js'
import {
  DEFAULT_SUMMARY_TIMEOUT_MS,
  refineWorkingSummary,
  resolveCompactionBudget,
  shouldAutoCompact,
} from './summarizer.js'

const base: WorkingSummary = {
  version: 2,
  goal: 'ship the cache-aware compaction',
  decisions: ['Decision: keep deterministic fallback'],
  files: [{ path: 'src/sessions/summarizer.ts', hash: 'a'.repeat(64), edited: true }],
  tests: [{ command: 'npm test -- src/sessions/summarizer.test.ts', status: 'unknown' }],
  unresolved: ['abort must not persist a partial checkpoint'],
  childReports: ['child-123'],
}

describe('refineWorkingSummary', () => {
  it('makes no provider call when no summarizer is injected', async () => {
    await expect(refineWorkingSummary(base)).resolves.toEqual(base)
  })

  it('falls back when an injected summarizer ignores its timeout signal', async () => {
    const provider = { summarize: () => new Promise<WorkingSummary>(() => {}) }

    await expect(refineWorkingSummary(base, provider, { timeoutMs: 10 })).resolves.toEqual(base)
  })

  it('uses the deterministic summary when the injected summarizer times out', async () => {
    const provider = {
      summarize: (_input: WorkingSummary, signal: AbortSignal) => new Promise<WorkingSummary>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      }),
    }

    await expect(refineWorkingSummary(base, provider, { timeoutMs: 10 })).resolves.toEqual(base)
  })

  it('uses the deterministic summary when the injected provider returns an invalid schema', async () => {
    const provider = {
      summarize: async () => ({ version: 2, goal: 42 } as unknown as WorkingSummary),
    }

    await expect(refineWorkingSummary(base, provider)).resolves.toEqual(base)
  })

  it('uses a valid provider summary without losing required entries', async () => {
    const refined: WorkingSummary = { ...base, goal: 'refined goal' }
    const provider = { summarize: vi.fn(async () => refined) }

    await expect(refineWorkingSummary(base, provider)).resolves.toEqual(refined)
    expect(provider.summarize).toHaveBeenCalledOnce()
    expect(DEFAULT_SUMMARY_TIMEOUT_MS).toBe(60_000)
  })
})

describe('compaction budget', () => {
  it('never lets recent history and the summary exceed available history tokens', () => {
    const budget = resolveCompactionBudget({
      contextWindow: 4096,
      fixedTokens: 1000,
      summaryTokens: 2000,
      recentTokens: 8000,
    })

    expect(budget.availableHistoryTokens).toBe(2072)
    expect(budget.summaryTokens).toBe(1036)
    expect(budget.keepTokens).toBe(1036)
    expect(budget.keepTokens + budget.summaryTokens).toBeLessThanOrEqual(budget.availableHistoryTokens)
  })

  it('treats a tiny context as a hard limit instead of an unlimited window', () => {
    const budget = resolveCompactionBudget({
      contextWindow: 1024,
      fixedTokens: 900,
      summaryTokens: 2000,
      recentTokens: 8000,
    })

    expect(budget.availableHistoryTokens).toBe(0)
    expect(budget.keepTokens).toBe(0)
    expect(budget.summaryTokens).toBe(0)
  })

  it('triggers automatic compaction only after the history exceeds the available budget', () => {
    expect(shouldAutoCompact({ historyTokens: 9000, availableHistoryTokens: 8000 })).toBe(true)
    expect(shouldAutoCompact({ historyTokens: 8000, availableHistoryTokens: 8000 })).toBe(false)
  })
})
