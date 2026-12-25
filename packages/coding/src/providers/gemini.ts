import { PROVIDER_MESSAGES as MSG } from '../messages/providers.js'
import { randomUUID } from 'node:crypto'
import { type ModelEvent, type ModelRequest, type ProviderAdapter, type ToolCall } from '../contracts/model.js'
import { ConfigError } from '../config/schema.js'
import { NativeTransport, argumentsObject, checked, checkAbort, httpError, invalid, object, text, tokens, validateModel, type NativeOptions } from './native-http.js'
import { incompatibleHistory, providerState, validateHistory } from './provider-state.js'

const SKIP_SIGNATURE = 'skip_thought_signature_validator'

/** The major version in a name like `gemini-3-pro` or `models/gemini-2.5-flash`; 0 when there is none. */
function geminiMajor(model: string): number {
  return Number(/^(?:models\/)?gemini-(\d+)/.exec(model)?.[1] ?? 0)
}

export class GeminiAdapter implements ProviderAdapter {
  private readonly transport: NativeTransport
  /** endpoint must explicitly contain {model} in the path and alt=sse in the query. */
  constructor(options: NativeOptions) {
    this.transport = new NativeTransport(options, 'x-goog-api-key')
    const url = new URL(this.transport.endpoint)
    if ((url.pathname.match(/%7Bmodel%7D|\{model\}/gi) ?? []).length !== 1 || url.searchParams.get('alt') !== 'sse') {
      throw new ConfigError(MSG.geminiEndpoint)
    }
  }

  async *stream(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelEvent> {
    checkAbort(signal); validateModel(request.model)
    validateHistory(request, 'gemini', this.transport.endpoint)
    const contents: { role: string; parts: any[] }[] = []
    const system: { text: string }[] = []
    const requiresSignature = geminiMajor(request.model) >= 3
    const wireIds = new Map<string, string | undefined>()
    for (const message of request.messages) {
      if (message.role === 'system') { system.push({ text: message.content }); continue }
      if (message.role === 'tool') {
        const id = wireIds.get(message.toolCallId)
        const part = { functionResponse: { ...(id !== undefined && { id }), name: message.toolName, response: { output: message.content } } }
        if (contents.at(-1)?.role === 'user') contents.at(-1)!.parts.push(part)
        else contents.push({ role: 'user', parts: [part] })
      } else if (message.role === 'assistant' && message.providerState) {
        const data = message.providerState.data
        if (!object(data) || data.role !== 'model' || !Array.isArray(data.parts)) throw incompatibleHistory()
        const nativeCalls = data.parts.filter((part: any) => part.functionCall).map((part: any) => part.functionCall)
        if (nativeCalls.length !== (message.toolCalls?.length ?? 0)) throw incompatibleHistory()
        message.toolCalls?.forEach((call, index) => wireIds.set(call.id, nativeCalls[index].id))
        contents.push(structuredClone(data) as { role: string; parts: any[] })
      } else {
        const parts: unknown[] = message.content ? [{ text: message.content }] : []
        if (message.role === 'assistant') for (const call of message.toolCalls ?? []) {
          wireIds.set(call.id, call.id)
          // Gemini 3 rejects a call of the current turn without a signature; the API did not generate this one.
          const unsigned = requiresSignature && !parts.some((part: any) => part.functionCall)
          parts.push({ functionCall: { id: call.id, name: call.name, args: call.arguments }, ...(unsigned && { thoughtSignature: SKIP_SIGNATURE }) })
        }
        contents.push({ role: message.role === 'assistant' ? 'model' : 'user', parts })
      }
    }
    const body = { contents,
      ...(system.length > 0 && { systemInstruction: { parts: system } }),
      ...((request.temperature !== undefined || request.maxOutputTokens !== undefined) && { generationConfig: {
        ...(request.temperature !== undefined && { temperature: request.temperature }),
        ...(request.maxOutputTokens !== undefined && { maxOutputTokens: request.maxOutputTokens }) } }),
      ...(request.tools.length > 0 && { tools: [{ functionDeclarations: request.tools.map(tool => ({ name: tool.name,
        description: tool.description, parametersJsonSchema: tool.inputSchema })) }] }),
    }
    const parts: Record<string, any>[] = [], calls: ToolCall[] = []
    const ids = new Set<string>()
    let content = '', finished = false
    let usage: { inputTokens?: number; outputTokens?: number } | undefined
    for await (const chunk of this.transport.stream(body, signal, request.model)) {
      const events: ModelEvent[] = []
      if (chunk.error) throw httpError(Number(chunk.error.code) || 500)
      if (chunk.promptFeedback?.blockReason) throw invalid(MSG.geminiBlockedPrompt)
      if (!Array.isArray(chunk.candidates) || chunk.candidates.length > 1) throw invalid(MSG.geminiMaxOneCandidate)
      for (const candidate of chunk.candidates) {
        if (!object(candidate) || (candidate.index !== undefined && candidate.index !== 0)) throw invalid(MSG.geminiInvalidCandidate)
        const incoming = candidate.content?.parts ?? []
        if (!Array.isArray(incoming) || (finished && incoming.length > 0)
          || (candidate.content?.role !== undefined && candidate.content.role !== 'model')) throw invalid(MSG.geminiInvalidParts)
        for (const part of incoming) {
          if (!object(part)) throw invalid(MSG.geminiInvalidPart)
          if (part.thoughtSignature !== undefined) text(part.thoughtSignature)
          if (part.functionCall !== undefined) {
            const call = part.functionCall
            if (!object(call) || call.partialArgs !== undefined || call.willContinue !== undefined) throw invalid(MSG.geminiIncompleteFunctionCall)
            const id = call.id === undefined ? randomUUID() : text(call.id), name = text(call.name)
            if (!id || !name || ids.has(id)) throw invalid(MSG.geminiInvalidFunctionCall)
            ids.add(id)
            const args = argumentsObject(call.args ?? {})
            calls.push({ id, name, arguments: args })
            events.push({ type: 'tool-call-delta', id, name, argumentsDelta: JSON.stringify(args) })
          } else if (part.text !== undefined) {
            const fragment = text(part.text)
            if (part.thought !== true) { content += fragment; if (fragment) events.push({ type: 'text-delta', text: fragment }) }
          } else if (!part.thoughtSignature) throw invalid(MSG.geminiUnsupportedPart)
          parts.push(structuredClone(part))
        }
        if (candidate.finishReason !== undefined) {
          if (finished || candidate.finishReason !== 'STOP') throw invalid(MSG.geminiStoppedEarly)
          finished = true
        }
      }
      if (chunk.usageMetadata) {
        const metadata = chunk.usageMetadata
        const next = { inputTokens: tokens(metadata.promptTokenCount),
          outputTokens: tokens(metadata.candidatesTokenCount ?? 0) + tokens(metadata.thoughtsTokenCount ?? 0) }
        if (usage && (next.inputTokens < usage.inputTokens! || next.outputTokens < usage.outputTokens!)) throw invalid(MSG.anthropicUsageDecreased)
        usage = next
      } else if (chunk.candidates.length === 0) throw invalid(MSG.invalidChunk)
      yield* checked(events, signal)
    }
    if (!finished) throw invalid(MSG.geminiMissingStop)
    const events: ModelEvent[] = usage ? [{ type: 'usage', usage }] : []
    events.push({ type: 'end', providerState: providerState('gemini', this.transport.endpoint, request.model, { role: 'model', parts }, content, calls) })
    yield* checked(events, signal)
  }
}
