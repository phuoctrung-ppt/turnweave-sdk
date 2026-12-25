import type { ModelUsage } from '../contracts/model.js'

/**
 * Adds the usage of one round. Input and output are left out once a round did not report them, because a total without it would be too
 * low. Providers leave cached tokens out when there are none, so those count as zero.
 */
export function addUsage(total: ModelUsage | undefined, round: ModelUsage): ModelUsage {
  if (!total) return { ...round }
  const sum: ModelUsage = {}
  for (const key of ['inputTokens', 'outputTokens'] as const) {
    if (total[key] !== undefined && round[key] !== undefined) sum[key] = total[key] + round[key]
    else {
      const minimum = key === 'inputTokens' ? 'minimumInputTokens' : 'minimumOutputTokens'
      const known = (total[key] ?? total[minimum] ?? 0) + (round[key] ?? round[minimum] ?? 0)
      if (known > 0) sum[minimum] = known
    }
  }
  for (const key of ['cacheReadInputTokens', 'cacheWriteInputTokens'] as const) {
    if (total[key] !== undefined || round[key] !== undefined) sum[key] = (total[key] ?? 0) + (round[key] ?? 0)
  }
  return sum
}
