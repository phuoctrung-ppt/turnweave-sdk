import { PROVIDER_MESSAGES as MSG } from '../messages/providers.js'
import { isDeepStrictEqual } from 'node:util'
import { ProviderError, type ModelEvent, type ModelRequest, type ProviderAdapter, type ToolCall } from '../contracts/model.js'
import { NativeTransport, checked, checkAbort, invalid, object, parseArguments, text, tokens, validateModel, type NativeOptions } from './native-http.js'
import { incompatibleHistory, providerState, validateHistory } from './provider-state.js'

export class OpenAIResponsesAdapter implements ProviderAdapter {
  private readonly transport: NativeTransport
  constructor(options: NativeOptions) { this.transport = new NativeTransport(options, 'authorization') }

  async *stream(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelEvent> {
    checkAbort(signal); validateModel(request.model)
    validateHistory(request, 'openai-responses', this.transport.endpoint)
    const input: unknown[] = []
    for (const message of request.messages) {
      if (message.role === 'tool') input.push({ type: 'function_call_output', call_id: message.toolCallId, output: message.content })
      else if (message.role === 'assistant' && message.providerState) {
        if (!Array.isArray(message.providerState.data)) throw incompatibleHistory()
        input.push(...message.providerState.data)
      } else {
        if (message.content) input.push({ role: message.role, content: message.content })
        if (message.role === 'assistant') for (const call of message.toolCalls ?? []) {
          input.push({ type: 'function_call', call_id: call.id, name: call.name, arguments: JSON.stringify(call.arguments) })
        }
      }
    }
    const body = { model: request.model, input, stream: true, store: false, include: ['reasoning.encrypted_content'],
      ...(request.reasoningEffort && { reasoning: { effort: request.reasoningEffort } }),
      ...(request.temperature !== undefined && { temperature: request.temperature }),
      ...(request.maxOutputTokens !== undefined && { max_output_tokens: request.maxOutputTokens }),
      ...(request.tools.length > 0 && { tools: request.tools.map(tool => ({ type: 'function', name: tool.name,
        description: tool.description, parameters: tool.inputSchema, strict: false })) }),
    }
    const items = new Map<number, { id: string; type: string; done?: Record<string, any>; text: string; call?: ToolCall; args: string }>()
    const callIds = new Set<string>()
    let content = ''
    for await (const event of this.transport.stream(body, signal)) {
      const events: ModelEvent[] = []
      const type = text(event.type)
      if (type === 'error' || type === 'response.failed') {
        const code = event.code ?? event.response?.error?.code
        throw new ProviderError(code === 'rate_limit_exceeded' || code === 'insufficient_quota' ? 'rate_limit' : 'server', MSG.openaiStreamError, code !== 'insufficient_quota')
      }
      if (type === 'response.incomplete') throw invalid('OpenAI response incomplete')
      if (type === 'response.output_item.added') {
        const index = tokens(event.output_index)
        const raw = event.item
        if (items.has(index) || !object(raw) || !['message', 'function_call', 'reasoning'].includes(raw.type)) throw invalid(MSG.openaiInvalidOutputItem)
        const item: { id: string; type: string; text: string; args: string; call?: ToolCall } = { id: text(raw.id), type: raw.type, text: '', args: '' }
        if (raw.type === 'function_call') {
          const id = text(raw.call_id), name = text(raw.name)
          if (!id || !name || callIds.has(id)) throw invalid(MSG.openaiInvalidFunctionCall)
          callIds.add(id)
          item.call = { id, name, arguments: {} }
          item.args = text(raw.arguments)
          events.push({ type: 'tool-call-delta', id, name, argumentsDelta: item.args })
        }
        items.set(index, item)
      } else if (type === 'response.output_text.delta' || type === 'response.function_call_arguments.delta') {
        const item = items.get(tokens(event.output_index))
        if (!item || item.done || item.id !== event.item_id) throw invalid(MSG.openaiDeltaWithoutItem)
        const fragment = text(event.delta)
        if (type === 'response.output_text.delta') {
          if (item.type !== 'message') throw invalid('text delta sai item')
          item.text += fragment; content += fragment
          if (fragment) events.push({ type: 'text-delta', text: fragment })
        } else {
          if (!item.call) throw invalid('arguments delta sai item')
          item.args += fragment
          events.push({ type: 'tool-call-delta', id: item.call.id, argumentsDelta: fragment })
        }
      } else if (type === 'response.output_item.done') {
        const item = items.get(tokens(event.output_index)), raw = event.item
        if (!item || item.done || !object(raw) || raw.id !== item.id || raw.type !== item.type) throw invalid(MSG.openaiInvalidItemDone)
        if (item.call) {
          if (raw.call_id !== item.call.id || raw.name !== item.call.name || text(raw.arguments) !== item.args) throw invalid(MSG.openaiFunctionCallChanged)
          item.call.arguments = parseArguments(item.args)
        } else if (item.type === 'message') {
          if (raw.role !== 'assistant' || !Array.isArray(raw.content) || raw.content.some((part: any) => !object(part) || part.type !== 'output_text')) throw invalid(MSG.openaiUnsupportedContent)
          if (raw.content.map((part: any) => text(part.text)).join('') !== item.text) throw invalid(MSG.openaiTextMismatch)
        } else if (!text(raw.encrypted_content)) throw invalid(MSG.openaiMissingEncryptedContent)
        item.done = raw
      } else if (type === 'response.completed') {
        const response = event.response
        if (!object(response) || response.status !== 'completed' || !Array.isArray(response.output)
          || response.output.length !== items.size) throw invalid(MSG.openaiInvalidCompleted)
        for (let i = 0; i < response.output.length; i++) {
          if (!items.get(i)?.done || !isDeepStrictEqual(items.get(i)!.done, response.output[i])) throw invalid(MSG.openaiOutputIncomplete)
        }
        if (response.usage) events.push({ type: 'usage', usage: { inputTokens: tokens(response.usage.input_tokens), outputTokens: tokens(response.usage.output_tokens) } })
        events.push({ type: 'end', providerState: providerState('openai-responses', this.transport.endpoint, request.model,
          response.output, content, [...items.values()].flatMap(item => item.call ? [item.call] : [])) })
        yield* checked(events, signal)
        return
      } else if (!['response.created', 'response.in_progress', 'response.queued', 'response.content_part.added', 'response.content_part.done',
        'response.output_text.done', 'response.function_call_arguments.done'].includes(type) && !type.startsWith('response.reasoning_summary_')) {
        throw invalid(MSG.openaiUnsupportedEvent)
      }
      yield* checked(events, signal)
    }
    throw invalid(MSG.openaiMissingCompleted)
  }
}
