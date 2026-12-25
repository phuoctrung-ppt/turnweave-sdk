import type { ModelRequest } from '../contracts/model.js'

const MAX_CACHE_BREAKPOINTS = 4

/** Select cache breakpoints only from the contiguous stable system-message prefix. */
export function selectCacheBreakpoints(request: ModelRequest): number[] {
  if (request.cacheHints?.policy !== 'stable-prefix-v1') return []

  let stablePrefixEnd = 0
  while (stablePrefixEnd < request.messages.length && request.messages[stablePrefixEnd].role === 'system') {
    stablePrefixEnd++
  }

  return [...new Set(request.cacheHints.messageIndices)]
    .filter(index => Number.isSafeInteger(index) && index >= 0 && index < stablePrefixEnd)
    .sort((left, right) => left - right)
    .slice(0, MAX_CACHE_BREAKPOINTS)
}
