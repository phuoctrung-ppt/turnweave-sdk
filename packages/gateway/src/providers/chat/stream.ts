import { appendToolDelta, toToolCall, type PendingToolCall } from '../../agent/tool-call.ts'
import type { ModelEvent, ModelRequest, ModelUsage } from '../../contracts/model.ts'
import { PROVIDER_MESSAGES as MSG } from '../../messages/providers.ts'
import { providerState } from '../provider-state.ts'
import { checkAbort, invalidStream, isObject, streamError } from './errors.ts'

const PROVIDER = 'chat-completions'

export async function* chatStream(
  body: ReadableStream<Uint8Array>,
  request: ModelRequest,
  endpoint: string,
  signal: AbortSignal,
): AsyncIterable<ModelEvent> {
  const calls = new Map<number, PendingCall>()
  let finished = false
  // finish_reason "length": the reply hit the output cap, so tool arguments may be cut short.
  let truncated = false
  // Read from the closing chunk: gateways put placeholder names on keep-alive chunks.
  let servedModel: string | undefined
  // Some services, such as DeepSeek, refuse later requests in which the thoughts of a reply are missing.
  let reasoning = ''
  let text = ''
  const said = new Map<string, PendingToolCall>()
  const end = (): ModelEvent => ({
    type: 'end',
    ...(truncated && { truncated }),
    ...(servedModel && { servedModel }),
    ...(reasoning && {
      providerState: providerState(
        PROVIDER,
        endpoint,
        request.model,
        { reasoning },
        text,
        truncated ? [] : [...said.values()].map(call => toToolCall(call).call),
      ),
    }),
  })
  for await (const data of readSse(body, signal)) {
    checkAbort(signal)
    if (data === '[DONE]') {
      if (!finished) throw invalidStream(MSG.missingFinishReason)
      yield end()
      return
    }
    let chunk: unknown
    try {
      chunk = JSON.parse(data)
    } catch {
      throw invalidStream(MSG.invalidSseJson)
    }
    if (isObject(chunk) && chunk.response === '' && !Array.isArray(chunk.choices)) {
      if (!isObject(chunk.usage)) throw invalidStream(MSG.invalidUsage)
      const usage = parseUsage(chunk.usage)
      if (Object.keys(usage).length > 0) yield { type: 'usage', usage }
      yield end()
      return
    }
    const failure = streamError(chunk)
    if (failure) throw failure
    if (!isObject(chunk) || !Array.isArray(chunk.choices)) {
      throw invalidStream(MSG.invalidChunk)
    }
    if (chunk.choices.length > 1) throw invalidStream(MSG.multipleChoices)
    for (const choice of chunk.choices) {
      if (finished || !isObject(choice) || choice.index !== 0 || !isObject(choice.delta)) {
        throw invalidStream(MSG.invalidChoiceOrder)
      }
      const delta = choice.delta
      if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content
      if (delta.content !== undefined && delta.content !== null) {
        if (typeof delta.content !== 'string') throw invalidStream(MSG.contentNotString)
        if (delta.content) {
          text += delta.content
          yield { type: 'text-delta', text: delta.content }
          checkAbort(signal)
        }
      }
      if (delta.tool_calls !== undefined && delta.tool_calls !== null) {
        if (!Array.isArray(delta.tool_calls)) throw invalidStream(MSG.toolCallsNotArray)
        for (const call of delta.tool_calls) {
          const event = toolDelta(call, calls)
          appendToolDelta(said, event)
          yield event
          checkAbort(signal)
        }
      }
      // Legacy function_call has no stable call ID and cannot satisfy ProviderAdapter.
      if (delta.function_call !== undefined) throw invalidStream(MSG.legacyFunctionCallWithoutId)
      if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
        if (typeof choice.finish_reason !== 'string' || !choice.finish_reason) throw invalidStream(MSG.invalidFinishReason)
        truncated = choice.finish_reason === 'length'
        if (typeof chunk.model === 'string') servedModel = chunk.model
        finished = true
      }
    }
    if (chunk.usage !== undefined && chunk.usage !== null) {
      if (!isObject(chunk.usage)) throw invalidStream(MSG.invalidUsage)
      const usage = parseUsage(chunk.usage)
      if (Object.keys(usage).length > 0) yield { type: 'usage', usage }
    }
  }
  throw invalidStream(MSG.endedBeforeDone)
}

interface PendingCall {
  id: string
  name: string
}

function toolDelta(raw: unknown, calls: Map<number, PendingCall>): Extract<ModelEvent, { type: 'tool-call-delta' }> {
  if (
    !isObject(raw) ||
    !Number.isSafeInteger(raw.index) ||
    (raw.index as number) < 0 ||
    !isObject(raw.function) ||
    (raw.type !== undefined && raw.type !== 'function')
  ) {
    throw invalidStream(MSG.invalidToolCall)
  }
  const index = raw.index as number
  let call = calls.get(index)
  if (!call) {
    if (typeof raw.id !== 'string' || !raw.id.trim() || typeof raw.function.name !== 'string' || !raw.function.name.trim()) {
      throw invalidStream(MSG.firstToolCallMissingId)
    }
    if ([...calls.values()].some(call => call.id === raw.id)) throw invalidStream(MSG.duplicateToolCallId)
    call = { id: raw.id, name: raw.function.name }
    calls.set(index, call)
  } else if ((raw.id !== undefined && raw.id !== call.id) || (raw.function.name !== undefined && raw.function.name !== call.name)) {
    throw invalidStream(MSG.toolCallIdentityChanged)
  }
  const fragment = raw.function.arguments
  if (fragment !== undefined && typeof fragment !== 'string') throw invalidStream(MSG.toolArgsDeltaNotString)
  return {
    type: 'tool-call-delta',
    id: call.id,
    ...(raw.function.name !== undefined && { name: call.name }),
    ...(fragment !== undefined && { argumentsDelta: fragment }),
  }
}

async function* readSse(body: ReadableStream<Uint8Array>, signal: AbortSignal): AsyncIterable<string> {
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let buffer = ''
  let data: string[] = []
  const abort = () => {
    void reader.cancel().catch(() => {})
  }
  signal.addEventListener('abort', abort, { once: true })
  try {
    while (true) {
      checkAbort(signal)
      const { value, done } = await reader.read()
      checkAbort(signal)
      try {
        buffer += decoder.decode(value, { stream: !done })
      } catch {
        throw invalidStream(MSG.invalidUtf8)
      }
      let match: RegExpExecArray | null
      while ((match = /\r\n|\r|\n/.exec(buffer))) {
        checkAbort(signal)
        // Wait for a possible LF in the next byte chunk.
        if (!done && match[0] === '\r' && match.index === buffer.length - 1) break
        const line = buffer.slice(0, match.index)
        buffer = buffer.slice(match.index + match[0].length)
        if (line === '') {
          if (data.length) yield data.join('\n')
          data = []
        } else if (line === 'data' || line.startsWith('data:')) {
          data.push(line.slice(5).replace(/^ /, ''))
        }
      }
      if (done) return
    }
  } finally {
    signal.removeEventListener('abort', abort)
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

/** Reads token counts, including cached input: DeepSeek reports
 * `prompt_cache_hit_tokens`, OpenAI `prompt_tokens_details.cached_tokens`. */
function parseUsage(raw: Record<string, unknown>): ModelUsage {
  const count = (value: unknown): number | undefined => {
    if (value === undefined || value === null) return undefined
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw invalidStream(MSG.invalidTokenUsage)
    return value
  }
  const details = isObject(raw.prompt_tokens_details) ? raw.prompt_tokens_details : {}
  const inputTokens = count(raw.prompt_tokens)
  const outputTokens = count(raw.completion_tokens)
  const cacheReadInputTokens = count(raw.prompt_cache_hit_tokens) ?? count(details.cached_tokens)
  return {
    ...(inputTokens !== undefined && { inputTokens }),
    ...(outputTokens !== undefined && { outputTokens }),
    ...(cacheReadInputTokens !== undefined && { cacheReadInputTokens }),
  }
}
