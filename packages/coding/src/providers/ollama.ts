import { PROVIDER_MESSAGES as MSG } from '../messages/providers.js'
import { Ollama, type Message, type Tool } from 'ollama'
import { rejectProviderState } from './provider-state.js'
import { ProviderError, type ModelEvent, type ModelMessage, type ModelRequest, type ModelToolSpec, type ProviderAdapter } from '../contracts/model.js'

export interface OllamaAdapterOptions {
  host: string
}

export class OllamaAdapter implements ProviderAdapter {
  private readonly client: Ollama

  constructor(options: OllamaAdapterOptions) {
    this.client = new Ollama({ host: options.host })
  }

  async *stream(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelEvent> {
    // done_reason "length": the reply hit num_predict.
    let truncated = false
    try {
      rejectProviderState(request)
      const response = await this.client.chat({
        model: request.model,
        messages: request.messages.map(toOllamaMessage),
        tools: request.tools.map(toOllamaTool),
        stream: true,
        options: {
          temperature: request.temperature,
          num_ctx: request.contextWindow,
          num_predict: request.maxOutputTokens,
        },
      })

      const abort = () => response.abort()
      if (signal.aborted) abort()
      else signal.addEventListener('abort', abort, { once: true })

      try {
        const seenCalls = new Set<string>()

        for await (const chunk of response) {
          if (chunk.message.content) {
            yield { type: 'text-delta', text: chunk.message.content }
          }

          for (const call of chunk.message.tool_calls ?? []) {
            const argumentsText = JSON.stringify(call.function.arguments ?? {})
            const key = `${call.function.name}\u0000${argumentsText}`
            if (seenCalls.has(key)) continue
            seenCalls.add(key)

            yield {
              type: 'tool-call-delta',
              id: crypto.randomUUID(),
              name: call.function.name,
              argumentsDelta: argumentsText,
            }
          }

          if (chunk.done) {
            truncated = chunk.done_reason === 'length'
            const usage = {
              ...(typeof chunk.prompt_eval_count === 'number' && { inputTokens: chunk.prompt_eval_count }),
              ...(typeof chunk.eval_count === 'number' && { outputTokens: chunk.eval_count }),
            }
            if (Object.keys(usage).length > 0) yield { type: 'usage', usage }
          }
        }
      } finally {
        signal.removeEventListener('abort', abort)
      }
    } catch (error) {
      if (signal.aborted) throw error
      throw normalizeError(error)
    }

    yield { type: 'end', ...(truncated && { truncated }) }
  }
}

function toOllamaMessage(message: ModelMessage): Message {
  if (message.role === 'tool') {
    return { role: 'tool', content: message.content, tool_name: message.toolName }
  }

  if (message.role === 'assistant' && message.toolCalls && message.toolCalls.length > 0) {
    return {
      role: 'assistant',
      content: message.content,
      tool_calls: message.toolCalls.map(call => ({
        function: { name: call.name, arguments: call.arguments },
      })),
    }
  }

  return { role: message.role, content: message.content }
}

function toOllamaTool(spec: ModelToolSpec): Tool {
  return {
    type: 'function',
    function: {
      name: spec.name,
      description: spec.description,
      parameters: spec.inputSchema as unknown as Tool['function']['parameters'],
    },
  }
}

function normalizeError(error: unknown): ProviderError {
  if (error instanceof ProviderError) return error

  const status = (error as { status_code?: unknown })?.status_code
  const message = error instanceof Error ? error.message : String(error)

  if (typeof status === 'number') {
    if (status === 401 || status === 403) {
      return new ProviderError('auth', MSG.ollamaAuth(status), false, { cause: error })
    }
    if (status === 404) {
      return new ProviderError('model_not_found', MSG.ollamaNotFound, false, { cause: error })
    }
    if (status === 429) {
      return new ProviderError('rate_limit', MSG.ollamaRateLimit, true, { cause: error })
    }
    if (status >= 500) {
      return new ProviderError('server', MSG.ollamaServer(status), true, { cause: error })
    }
    return new ProviderError('unknown', MSG.ollamaHttp(status, message), false, { cause: error })
  }

  if (/Did not receive done/i.test(message)) {
    return new ProviderError('invalid_stream', MSG.ollamaInvalidStream, false, { cause: error })
  }

  if (/fetch failed|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET/i.test(message)) {
    return new ProviderError('unavailable', MSG.ollamaUnavailable, true, { cause: error })
  }

  return new ProviderError('unknown', message, false, { cause: error })
}
