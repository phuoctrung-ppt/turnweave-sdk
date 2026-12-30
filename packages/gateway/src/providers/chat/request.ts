import type { ModelMessage, ModelRequest } from '../../contracts/model.ts'
import { incompatibleHistory } from '../provider-state.ts'

const PROVIDER = 'chat-completions'

export function requestBody(request: ModelRequest, endpoint: string, includeUsage: boolean): string {
  return JSON.stringify({
    model: request.model,
    messages: request.messages.map(message => toChatMessage(message, endpoint)),
    ...(request.tools.length > 0 && {
      tools: request.tools.map(tool => ({
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.inputSchema,
        },
      })),
    }),
    stream: true,
    ...(includeUsage && { stream_options: { include_usage: true } }),
    ...(request.temperature !== undefined && {
      temperature: request.temperature,
    }),
    ...(request.maxOutputTokens !== undefined && {
      max_tokens: request.maxOutputTokens,
    }),
    ...(request.reasoningEffort && {
      reasoning_effort: request.reasoningEffort,
    }),
  })
}

/** The thoughts behind a message, for the service they came from. Others neither need them nor should see them. */
function reasoningOf(message: ModelMessage, endpoint: string): string | undefined {
  const state = message.role === 'assistant' ? message.providerState : undefined
  if (!state) return undefined
  if (state.version !== 1 || state.provider !== PROVIDER || !isObject(state.data) || typeof state.data.reasoning !== 'string')
    throw incompatibleHistory()
  return state.endpoint === endpoint ? state.data.reasoning : undefined
}

function toChatMessage(message: ModelMessage, endpoint: string) {
  const reasoning = reasoningOf(message, endpoint)
  if (message.role === 'tool')
    return {
      role: 'tool',
      content: message.content,
      tool_call_id: message.toolCallId,
    }
  const images = message.role === 'user' ? message.images?.filter(image => image.data !== undefined) : undefined
  if (images?.length)
    return {
      role: message.role,
      content: [
        { type: 'text', text: message.content },
        ...images.map(image => ({
          type: 'image_url',
          image_url: { url: `data:${image.mediaType};base64,${image.data}` },
        })),
      ],
    }
  return {
    role: message.role,
    content: message.content,
    ...(reasoning !== undefined && { reasoning_content: reasoning }),
    ...(message.role === 'assistant' &&
      message.toolCalls?.length && {
        tool_calls: message.toolCalls.map(call => ({
          id: call.id,
          type: 'function',
          function: {
            name: call.name,
            arguments: JSON.stringify(call.arguments),
          },
        })),
      }),
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
