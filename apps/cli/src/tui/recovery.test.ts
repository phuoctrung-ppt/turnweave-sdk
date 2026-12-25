import { describe, expect, it } from 'vitest'
import { ProviderError } from '@turnweave/coding/contracts/model.js'
import { describeFailure, retryDelayMs } from './recovery.js'

describe('provider recovery', () => {
  it('offers retry for transient errors and a concrete action for credential errors', () => {
    expect(describeFailure(new ProviderError('unavailable', 'offline', true))).toMatchObject({ code: 'unavailable', retryable: true })
    expect(describeFailure(new ProviderError('auth', 'unauthorized', false))).toMatchObject({ retryable: false, action: expect.stringContaining('/provider') })
  })
  it('caps exponential backoff and never retries unknown errors automatically', () => {
    expect([0, 1, 2, 8].map(retryDelayMs)).toEqual([1000, 2000, 4000, 30000])
    expect(describeFailure(new Error('oops')).retryable).toBe(false)
  })
})
