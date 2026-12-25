import { ProviderError, type ModelEvent, type ModelRequest, type ProviderAdapter, type ToolCall } from '../contracts/model.js'
import { ConfigError } from '../config/schema.js'
import { NativeTransport, argumentsObject, checked, checkAbort, invalid, object, parseArguments, text, tokens, validateModel, type NativeOptions } from './native-http.js'
import { PROVIDER_MESSAGES as MSG } from '../messages/providers.js'
import { incompatibleHistory, providerState, validateHistory } from './provider-state.js'
import { selectCacheBreakpoints } from '../prompts/cache-policy.js'

export interface AnthropicOptions extends NativeOptions { maxTokens: number }

export class AnthropicAdapter implements ProviderAdapter {
  private readonly transport: NativeTransport
  private readonly maxTokens: number
  constructor(options: AnthropicOptions) {
    this.transport = new NativeTransport(options, 'x-api-key')
    if (!Number.isSafeInteger(options.maxTokens) || options.maxTokens < 1) throw new ConfigError(MSG.anthropicMaxTokens)
    this.maxTokens = options.maxTokens
  }

  async *stream(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelEvent> {
    checkAbort(signal); validateModel(request.model)
    validateHistory(request, 'anthropic', this.transport.endpoint)
    const system: Array<{ type: 'text'; text: string; cache_control?: { type: 'ephemeral'; ttl: '5m' } }> = []
    const cacheBreakpoints = new Set(selectCacheBreakpoints(request))
    const messages: { role: string; content: any[] }[] = []
    for (const [messageIndex, message] of request.messages.entries()) {
      if (message.role === 'system') {
        system.push({ type: 'text', text: message.content,
          ...(cacheBreakpoints.has(messageIndex) && { cache_control: { type: 'ephemeral', ttl: '5m' } }),
        })
        continue
      }
      if (message.role === 'tool') {
        const part = { type: 'tool_result', tool_use_id: message.toolCallId, content: message.content }
        if (messages.at(-1)?.role === 'user') messages.at(-1)!.content.push(part)
        else messages.push({ role: 'user', content: [part] })
      } else if (message.role === 'assistant' && message.providerState) {
        if (!Array.isArray(message.providerState.data)) throw incompatibleHistory()
        messages.push({ role: 'assistant', content: structuredClone(message.providerState.data) })
      } else {
        const content: unknown[] = message.content ? [{ type: 'text', text: message.content }] : []
        if (message.role === 'assistant') for (const call of message.toolCalls ?? []) content.push({ type: 'tool_use', id: call.id, name: call.name, input: call.arguments })
        messages.push({ role: message.role, content })
      }
    }
    const body = { model: request.model, max_tokens: Math.min(this.maxTokens, request.maxOutputTokens ?? Infinity), stream: true, messages,
      ...(system.length > 0 && { system: cacheBreakpoints.size > 0 ? system : system.map(block => block.text).join('\n\n') }),
      ...(request.temperature !== undefined && { temperature: request.temperature }),
      ...(request.tools.length > 0 && { tools: request.tools.map(tool => ({ name: tool.name, description: tool.description, input_schema: tool.inputSchema })) }),
    }
    const blocks: { raw: Record<string, any>; args: string; closed: boolean }[] = []
    const calls: ToolCall[] = []
    const ids = new Set<string>()
    let started = false, stopped = false, content = ''
    let inputTokens: number | undefined, outputTokens: number | undefined
    let cacheReadInputTokens: number | undefined, cacheWriteInputTokens: number | undefined
    for await (const event of this.transport.stream(body, signal)) {
      const events: ModelEvent[] = []
      const type = text(event.type)
      if (type === 'ping') continue
      if (type === 'error') {
        const code = event.error?.type
        throw new ProviderError(code === 'rate_limit_error' ? 'rate_limit' : code === 'authentication_error' ? 'auth' : 'server',
          MSG.anthropicStreamError, code === 'rate_limit_error' || code === 'overloaded_error' || code === 'api_error')
      }
      if (type === 'message_start') {
        if (started || !object(event.message) || !Array.isArray(event.message.content) || event.message.content.length) throw invalid(MSG.anthropicInvalidMessageStart)
        started = true
        const usage = event.message.usage
        if (usage) {
          const uncachedInputTokens = tokens(usage.input_tokens)
          cacheReadInputTokens = usage.cache_read_input_tokens === undefined ? undefined : tokens(usage.cache_read_input_tokens)
          cacheWriteInputTokens = usage.cache_creation_input_tokens === undefined ? undefined : tokens(usage.cache_creation_input_tokens)
          inputTokens = uncachedInputTokens + (cacheReadInputTokens ?? 0) + (cacheWriteInputTokens ?? 0)
          outputTokens = tokens(usage.output_tokens)
        }
      } else {
        if (!started) throw invalid(MSG.anthropicMissingMessageStart)
        if (type === 'content_block_start') {
          const raw = event.content_block
          if (stopped || tokens(event.index) !== blocks.length || !object(raw)
            || !['text', 'thinking', 'redacted_thinking', 'tool_use'].includes(raw.type)) throw invalid(MSG.anthropicUnsupportedContentBlock)
          if (raw.type === 'tool_use') {
            const id = text(raw.id), name = text(raw.name)
            if (!id || !name || ids.has(id)) throw invalid(MSG.anthropicInvalidToolUse)
            argumentsObject(raw.input); ids.add(id)
            events.push({ type: 'tool-call-delta', id, name })
          } else if (raw.type === 'text') {
            content += text(raw.text)
            if (raw.text) events.push({ type: 'text-delta', text: raw.text })
          } else if (raw.type === 'thinking') { text(raw.thinking); text(raw.signature) }
          else text(raw.data)
          blocks.push({ raw: structuredClone(raw), args: '', closed: false })
        } else if (type === 'content_block_delta') {
          const block = blocks[tokens(event.index)], delta = event.delta
          if (!block || block.closed || stopped || !object(delta)) throw invalid(MSG.anthropicDeltaWithoutBlock)
          const raw = block.raw
          if (delta.type === 'text_delta' && raw.type === 'text') {
            const fragment = text(delta.text); raw.text += fragment; content += fragment
            events.push({ type: 'text-delta', text: fragment })
          } else if (delta.type === 'thinking_delta' && raw.type === 'thinking') raw.thinking += text(delta.thinking)
          else if (delta.type === 'signature_delta' && raw.type === 'thinking') raw.signature += text(delta.signature)
          else if (delta.type === 'input_json_delta' && raw.type === 'tool_use') {
            if (Object.keys(raw.input).length > 0) throw invalid(MSG.anthropicToolInputMixed)
            const fragment = text(delta.partial_json); block.args += fragment
            events.push({ type: 'tool-call-delta', id: raw.id, argumentsDelta: fragment })
          } else throw invalid(MSG.anthropicUnsupportedContentDelta)
        } else if (type === 'content_block_stop') {
          const block = blocks[tokens(event.index)]
          if (!block || block.closed) throw invalid(MSG.anthropicInvalidBlockStop)
          block.closed = true
          if (block.raw.type === 'tool_use') {
            if (block.args) block.raw.input = parseArguments(block.args)
            else events.push({ type: 'tool-call-delta', id: block.raw.id, argumentsDelta: JSON.stringify(block.raw.input) })
            calls.push({ id: block.raw.id, name: block.raw.name, arguments: block.raw.input })
          }
          if (block.raw.type === 'thinking' && !block.raw.signature) throw invalid(MSG.anthropicThinkingMissingSignature)
        } else if (type === 'message_delta') {
          if (blocks.some(b => !b.closed) || !object(event.delta)) throw invalid(MSG.anthropicMessageDeltaBeforeBlocks)
          if (event.delta.stop_reason !== undefined && event.delta.stop_reason !== null) {
            if (!['end_turn', 'tool_use', 'stop_sequence'].includes(event.delta.stop_reason)) throw invalid(MSG.anthropicStoppedEarly)
            stopped = true
          }
          if (event.usage) {
            const nextOutput = tokens(event.usage.output_tokens)
            if (outputTokens !== undefined && nextOutput < outputTokens) throw invalid(MSG.anthropicUsageDecreased)
            outputTokens = nextOutput
          }
        } else if (type === 'message_stop') {
          if (!stopped || blocks.some(b => !b.closed)) throw invalid(MSG.anthropicMessageStopIncomplete)
          if (inputTokens !== undefined || outputTokens !== undefined) events.push({ type: 'usage', usage: {
            ...(inputTokens !== undefined && { inputTokens }), ...(outputTokens !== undefined && { outputTokens }),
            ...(cacheReadInputTokens !== undefined && { cacheReadInputTokens }),
            ...(cacheWriteInputTokens !== undefined && { cacheWriteInputTokens }),
          } })
          events.push({ type: 'end', providerState: providerState('anthropic', this.transport.endpoint, request.model, blocks.map(b => b.raw), content, calls) })
          yield* checked(events, signal)
          return
        } else throw invalid(MSG.anthropicUnsupportedEvent)
      }
      yield* checked(events, signal)
    }
    throw invalid(MSG.anthropicMissingMessageStop)
  }
}
