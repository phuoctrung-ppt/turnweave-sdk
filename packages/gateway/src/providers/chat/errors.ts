import { ProviderError } from '../../contracts/model.ts'
import { PROVIDER_MESSAGES as MSG } from '../../messages/providers.ts'
import { redact } from '../../config/secrets.ts'

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function checkAbort(signal: AbortSignal): void {
  if (signal.aborted) throw new DOMException(MSG.requestAborted, 'AbortError')
}

export function invalidStream(reason: string): ProviderError {
  return new ProviderError('invalid_stream', MSG.invalidChatStream(reason), false)
}

/** How servers say that a request does not fit the model. There is no common code for it. */
const TOO_LONG = /context[ _](length|window|size)|maximum context|(prompt|input|request) is too long|too many (input )?tokens/i

export function httpError(status: number, detail?: string, retryAfterMs?: number): ProviderError {
  const message = MSG.chatHttpError(status, detail)
  if (status === 401 || status === 403) return new ProviderError('auth', message, false, { status })
  if (status === 404) return new ProviderError('model_not_found', message, false, { status })
  if (status === 429) return new ProviderError('rate_limit', message, true, { retryAfterMs, status })
  if (status === 413 || (status === 400 && detail && TOO_LONG.test(detail))) return new ProviderError('context_exceeded', message, false, { status })
  if (status >= 500) return new ProviderError('server', message, true, { retryAfterMs, status })
  return new ProviderError('unknown', message, false, { status })
}

/** Parses an HTTP Retry-After value (seconds or HTTP date) into milliseconds. */
export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | undefined {
  if (!value) return undefined
  const trimmed = value.trim()
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Math.round(Number(trimmed) * 1000)
  const at = Date.parse(trimmed)
  return Number.isNaN(at) ? undefined : Math.max(0, at - now)
}

const ERROR_DETAIL_LIMIT = 300
const ERROR_BODY_LIMIT = 16 * 1024

/**
 * OpenAI-compatible gateways (LiteLLM, OpenRouter, vLLM, routers) report upstream
 * failures as `{"error": {...}}`, also mid-stream after HTTP 200. Only the structured
 * message is surfaced, flattened and bounded; normalizeError redacts configured secrets.
 */
function gatewayDetail(error: unknown): string {
  const raw = isObject(error) ? error.message : error
  const text = typeof raw === 'string' ? raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim() : ''
  if (!text) return MSG.gatewayErrorWithoutMessage
  return text.length > ERROR_DETAIL_LIMIT ? `${text.slice(0, ERROR_DETAIL_LIMIT)}…` : text
}

export function streamError(chunk: unknown): ProviderError | undefined {
  if (!isObject(chunk) || chunk.error === undefined || chunk.error === null) return undefined
  const error = chunk.error
  const message = MSG.gatewayStreamError(gatewayDetail(error))
  const fields = isObject(error) ? [error.code, error.type, error.status] : []
  const status = fields.find((value): value is number => typeof value === 'number' && Number.isInteger(value))
  const options = status !== undefined && status >= 400 && status < 600 ? { status } : undefined
  const label = fields
    .filter((value): value is string => typeof value === 'string')
    .join(' ')
    .toLowerCase()
  if (status === 401 || status === 403 || /auth|api_key|permission|unauthori[sz]ed|forbidden/.test(label))
    return new ProviderError('auth', message, false, options)
  if (status === 404 || /model_not_found|not_found/.test(label)) return new ProviderError('model_not_found', message, false, options)
  if (/context_length_exceeded/.test(label) || ((status === undefined || status === 400) && TOO_LONG.test(message)))
    return new ProviderError('context_exceeded', message, false, options)
  if (status === 429 || /rate_limit|quota|too_many/.test(label)) return new ProviderError('rate_limit', message, true, options)
  if ((status !== undefined && status >= 500) || /server_error|overloaded|unavailable|timeout|internal/.test(label))
    return new ProviderError('server', message, true, options)
  return new ProviderError('unknown', message, false, options)
}

/** Structured `error.message` from a bounded JSON error body; raw text bodies are never echoed. */
export async function errorBodyDetail(response: Response): Promise<string | undefined> {
  const body = response.body
  if (!body) return undefined
  const reader = body.getReader()
  try {
    if (!/\bjson\b/i.test(response.headers.get('content-type') ?? '')) return undefined
    const chunks: Uint8Array[] = []
    let size = 0
    while (size < ERROR_BODY_LIMIT) {
      const { value, done } = await reader.read()
      if (done) break
      chunks.push(value)
      size += value.byteLength
    }
    if (size >= ERROR_BODY_LIMIT) return undefined
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return isObject(parsed) && parsed.error !== undefined && parsed.error !== null ? gatewayDetail(parsed.error) : undefined
  } catch {
    return undefined
  } finally {
    await reader.cancel().catch(() => {})
  }
}

export function normalizeError(error: unknown, secrets: string[]): ProviderError {
  const message = redact(error instanceof Error ? error.message : String(error), secrets)
  // Never retain raw causes: transport errors may contain request headers or credentials.
  if (error instanceof ProviderError)
    return new ProviderError(error.code, message, error.retryable, { retryAfterMs: error.retryAfterMs, status: error.status })
  if (/fetch failed|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|terminated/i.test(message)) {
    return new ProviderError('unavailable', message, true)
  }
  return new ProviderError('unknown', message, false)
}
