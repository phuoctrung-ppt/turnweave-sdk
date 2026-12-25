// Model and provider contracts shared by every layer: messages, requests,
// streamed events and provider errors. This module depends on nothing else.

// ── Model messages ────────────────────────────────────────────────────────────

export interface ToolCall {
  id: string
  name: string
  arguments: Record<string, unknown>
}

/** JSON-serializable continuation data. Consumers preserve it; only its adapter interprets data. */
export interface ProviderState {
  version: 1
  provider: string
  endpoint: string
  model: string
  data: unknown
  text: string
  toolCalls: ToolCall[]
}

export type ImageMediaType = 'image/png' | 'image/jpeg' | 'image/webp'

/** An image in the conversation. The bytes live in the ImageStore under `sha256`. */
export interface ImageRef {
  sha256: string
  mediaType: ImageMediaType
  width: number
  height: number
  bytes: number
  /** Path or label the model knows the image by. */
  name: string
}

export type ModelMessage = (
  | { role: 'system'; content: string }
  | {
      role: 'user'
      content: string
      /** Runtime-only raw goal, retained in history for retry/resume. */ retrievalQuery?: string
      /** `data` (base64) is set only on the request handed to an adapter, never in history. */
      images?: Array<ImageRef & { data?: string }>
    }
  | { role: 'assistant'; content: string; toolCalls?: ToolCall[]; providerState?: ProviderState }
  | { role: 'tool'; content: string; toolCallId: string; toolName: string; toolSuccess?: boolean; toolCompletionUnknown?: boolean }
) & { /** Runtime audit visibility; never sent to the provider. */ internal?: boolean }

export interface ModelToolSpec {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

/** Effort scale shared by the APIs that take one. */
export type ReasoningEffort = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export interface ModelRequest {
  model: string
  messages: ModelMessage[]
  tools: ModelToolSpec[]
  cacheHints?: { policy: 'stable-prefix-v1'; messageIndices: number[] }
  temperature?: number
  contextWindow?: number
  /** Most output tokens this reply may use; adapters forward it as the provider's own limit. */
  maxOutputTokens?: number
  /** How much the model reasons before it answers; absent keeps the model's default. */
  reasoningEffort?: ReasoningEffort
}

// ── Provider stream ───────────────────────────────────────────────────────────

export interface ModelUsage {
  /** Reported lower bounds when at least one round omitted the corresponding exact count. */
  minimumInputTokens?: number
  minimumOutputTokens?: number
  /** Total input tokens, including cached input tokens. */
  inputTokens?: number
  outputTokens?: number
  cacheReadInputTokens?: number
  cacheWriteInputTokens?: number
}

export type ModelEvent =
  | { type: 'text-delta'; text: string }
  | { type: 'tool-call-delta'; id: string; name?: string; argumentsDelta?: string }
  | { type: 'usage'; usage: ModelUsage }
  /**
   * `truncated`: the provider stopped because the reply reached the output token cap.
   * `servedModel`: the model the provider says wrote the reply; a gateway may pick another than requested.
   */
  | { type: 'end'; providerState?: ProviderState; truncated?: boolean; servedModel?: string }

export interface ProviderAdapter {
  stream(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelEvent>
}

export type ProviderErrorCode =
  'auth' | 'model_not_found' | 'rate_limit' | 'server' | 'unavailable' | 'invalid_stream' | 'incompatible_history' | 'context_exceeded' | 'unknown'

export class ProviderError extends Error {
  /** Wait the provider asked for (HTTP Retry-After), when it sent one. */
  readonly retryAfterMs?: number
  /** HTTP status, when the provider answered with an error status. */
  readonly status?: number

  constructor(
    readonly code: ProviderErrorCode,
    message: string,
    readonly retryable: boolean,
    options?: { cause?: unknown; retryAfterMs?: number; status?: number },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'ProviderError'
    if (options?.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs
    if (options?.status !== undefined) this.status = options.status
  }
}
