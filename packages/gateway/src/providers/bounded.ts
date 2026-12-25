import { untilAborted } from '../agent/abortable.js'
import type { ProviderAdapter } from '../contracts/model.js'

export type Capabilities = {
  vision?: boolean
  tools?: boolean
  usage?: boolean
}
/**
 * Ends a request when the provider sends nothing: `first` ms for the first event, `idle` ms between two events. Refuses images and tools
 * that the model is known not to take.
 */
export function boundedProvider(
  provider: ProviderAdapter,
  caps: Capabilities = {},
  first = 90000,
  idle = 60000,
): ProviderAdapter {
  return {
    async *stream(request, signal) {
      if (caps.vision === false && request.messages.some((m) => m.role === 'user' && m.images?.length))
        throw new CapabilityError('This model does not accept images. Choose another model or clear image history.')
      if (caps.tools === false && request.tools?.length)
        throw new CapabilityError('This model does not support coding tools. Choose another model.')
      const controller = new AbortController()
      const combined = AbortSignal.any([signal, controller.signal])
      let timer: ReturnType<typeof setTimeout>
      const arm = (ms: number) => {
        clearTimeout(timer)
        timer = setTimeout(() => controller.abort(new DOMException('Provider timed out', 'TimeoutError')), ms)
      }
      arm(first)
      try {
        for await (const event of untilAborted(provider.stream(request, combined), combined)) {
          combined.throwIfAborted()
          // The time that the host takes with an event is not the provider's.
          clearTimeout(timer!)
          yield event
          arm(idle)
        }
        combined.throwIfAborted()
      } catch (error) {
        if (combined.aborted) throw combined.reason
        throw error
      } finally {
        clearTimeout(timer!)
        controller.abort()
      }
    },
  }
}

export class CapabilityError extends Error {}
