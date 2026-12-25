import { availableHistoryTokens } from '../prompts/composer.js'
import { isWorkingSummary, type WorkingSummary } from './summary.js'

/** A real model needs tens of seconds to rewrite a summary. */
export const DEFAULT_SUMMARY_TIMEOUT_MS = 60_000

export interface SummaryProvider {
  summarize(input: WorkingSummary, signal: AbortSignal): Promise<WorkingSummary>
}

export interface CompactionBudgetInput {
  contextWindow: number
  fixedTokens: number
  summaryTokens: number
  recentTokens: number
}

export interface CompactionBudget {
  availableHistoryTokens: number
  summaryTokens: number
  keepTokens: number
}

export function resolveCompactionBudget(input: CompactionBudgetInput): CompactionBudget {
  const outputReserve = Math.min(1024, Math.floor(input.contextWindow / 4))
  const available = availableHistoryTokens({
    contextWindow: input.contextWindow,
    outputReserve,
    fixedTokens: input.fixedTokens,
  })
  const summaryTokens = Math.min(input.summaryTokens, Math.floor(available / 2))
  const keepTokens = Math.min(input.recentTokens, available - summaryTokens)
  return { availableHistoryTokens: available, summaryTokens, keepTokens }
}

export function shouldAutoCompact(input: { historyTokens: number; availableHistoryTokens: number }): boolean {
  return input.historyTokens > input.availableHistoryTokens
}

export async function refineWorkingSummary(
  deterministic: WorkingSummary,
  provider?: SummaryProvider,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<WorkingSummary> {
  if (!provider) return deterministic
  options.signal?.throwIfAborted()
  const timeout = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_SUMMARY_TIMEOUT_MS)
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
  let rejectOnAbort!: (reason: unknown) => void
  const aborted = new Promise<never>((_resolve, reject) => { rejectOnAbort = reject })
  const reject = () => rejectOnAbort(signal.reason)
  signal.addEventListener('abort', reject, { once: true })
  try {
    const refined = await Promise.race([provider.summarize(structuredClone(deterministic), signal), aborted])
    options.signal?.throwIfAborted()
    return isWorkingSummary(refined) && preservesEvidence(deterministic, refined) ? refined : deterministic
  } catch {
    options.signal?.throwIfAborted()
    return deterministic
  } finally {
    signal.removeEventListener('abort', reject)
  }
}

function preservesEvidence(original: WorkingSummary, refined: WorkingSummary): boolean {
  const includesStrings = (required: string[], actual: string[]) => required.every(item => actual.includes(item))
  const files = new Set(refined.files.map(file => `${file.path}\0${file.hash ?? ''}\0${file.edited}`))
  const tests = new Set(refined.tests.map(test => `${test.command}\0${test.status}`))
  return original.files.every(file => files.has(`${file.path}\0${file.hash ?? ''}\0${file.edited}`))
    && original.tests.every(test => tests.has(`${test.command}\0${test.status}`))
    && includesStrings(original.decisions, refined.decisions)
    && includesStrings(original.unresolved, refined.unresolved)
    && includesStrings(original.childReports, refined.childReports)
}
