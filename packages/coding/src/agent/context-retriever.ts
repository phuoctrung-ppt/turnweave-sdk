import type { AgentOptions } from './types.js'
import { interruptible } from './interruptible.js'
import type { PolicyMode } from '../policy/engine.js'

export interface RetrieveTurnContextInput {
  query: string
  signal: AbortSignal
  mode: PolicyMode
  retriever?: AgentOptions['contextRetriever']
  contextEngine?: AgentOptions['contextEngine']
  diagnosticHint?: AgentOptions['diagnosticHint']
}

export async function retrieveTurnContext(input: RetrieveTurnContextInput): Promise<{ hint: string; retrieved: string; diagnostics: string }> {
  const { query, signal, mode, retriever, contextEngine, diagnosticHint } = input
  let hint = ''
  let retrieved = ''
  let diagnostics = ''

  if (contextEngine) {
    hint = await interruptible(contextEngine.formatHint(), signal)
  }

  if (diagnosticHint) {
    const scope = AbortSignal.any([signal, AbortSignal.timeout(1500)])
    try {
      diagnostics = (await interruptible(diagnosticHint(scope, mode), scope)).slice(0, 2000)
    } catch {
      // No placeholder: weak models read "unavailable" as tools being unavailable.
      signal.throwIfAborted()
    }
  }

  if (retriever) {
    const scopedQuery = query.slice(0, 2000)
    const scope = AbortSignal.any([signal, AbortSignal.timeout(1500)])
    try {
      retrieved = (await interruptible(retriever(scopedQuery, scope, mode), scope)).slice(0, 6000)
    } catch {
      signal.throwIfAborted()
    }
  }

  return { hint, retrieved, diagnostics }
}

