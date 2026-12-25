import { describe, expect, it } from 'vitest'
import type { ModelRequest } from '../contracts/model.js'
import { selectCacheBreakpoints } from './cache-policy.js'

function requestWithHints(messageIndices: number[], messages: ModelRequest['messages']): ModelRequest {
  return {
    model: 'test-model',
    messages,
    tools: [],
    cacheHints: { policy: 'stable-prefix-v1', messageIndices },
  } as ModelRequest
}

describe('selectCacheBreakpoints', () => {
  it('selects at most four hinted system messages from the stable prefix', () => {
    const request = requestWithHints([0, 1, 2, 3, 4, 5], [
      { role: 'system', content: 'system one' },
      { role: 'system', content: 'system two' },
      { role: 'system', content: 'system three' },
      { role: 'system', content: 'system four' },
      { role: 'system', content: 'system five' },
      { role: 'user', content: 'dynamic question' },
    ])

    expect(selectCacheBreakpoints(request)).toEqual([0, 1, 2, 3])
  })

  it('ignores hints for messages after the first non-system message', () => {
    const request = requestWithHints([0, 2], [
      { role: 'system', content: 'stable system' },
      { role: 'user', content: 'dynamic question' },
      { role: 'system', content: 'stale system after conversation' },
    ])

    expect(selectCacheBreakpoints(request)).toEqual([0])
  })

  it('returns no breakpoints when stable-prefix hints are absent', () => {
    const request: ModelRequest = {
      model: 'test-model',
      messages: [{ role: 'system', content: 'system' }, { role: 'user', content: 'question' }],
      tools: [],
    }

    expect(selectCacheBreakpoints(request)).toEqual([])
  })
})
