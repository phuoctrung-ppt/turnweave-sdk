import { PROVIDER_MESSAGES as MSG } from '../messages/providers.js'
import { ProviderError, type ModelEvent } from '../contracts/model.js'
import { ConfigError } from '../config/schema.js'
import { redact } from '../config/secrets.js'

export interface NativeOptions {
  endpoint: string
  baseUrl?: string
  apiKey?: string
  headers?: Record<string, string>
}

/** Shared HTTP/SSE transport only; each adapter owns its protocol state machine. */
export class NativeTransport {
  readonly endpoint: string
  private readonly headers: NativeOptions['headers']
  private readonly apiKey?: string
  constructor(options: NativeOptions, private readonly auth: 'authorization' | 'x-api-key' | 'x-goog-api-key') {
    try {
      if (!options.endpoint?.trim()) throw new Error()
      const url = new URL(options.endpoint, options.baseUrl)
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash) throw new Error()
      this.endpoint = url.href
    } catch { throw new ConfigError(MSG.nativeEndpoint) }
    if (options.apiKey !== undefined) {
      if (typeof options.apiKey !== 'string' || !options.apiKey.trim()) throw new ConfigError(MSG.emptyApiKey)
      headerValue(options.apiKey)
    }
    this.apiKey = options.apiKey
    this.headers = structuredClone(options.headers ?? {})
    const names = new Set<string>()
    for (const [name, value] of Object.entries(this.headers)) {
      const lower = name.toLowerCase()
      if (!/^[!#$%&'*+.^_`|~\w-]+$/.test(name) || names.has(lower)
        || /^(authorization|x-api-key|x-goog-api-key|anthropic-version|proxy-authorization|cookie|host|accept|content-type|content-length|transfer-encoding|connection|upgrade|trailer|te|expect)$/.test(lower)) throw new ConfigError(MSG.managedHeader)
      names.add(lower)
      if (typeof value !== 'string') throw new ConfigError(MSG.headerMustBeString)
      headerValue(value)
    }
  }

  async *stream(body: unknown, signal: AbortSignal, model?: string): AsyncIterable<Record<string, any>> {
    const secrets: string[] = []
    try {
      checkAbort(signal)
      const headers = new Headers({ accept: 'text/event-stream', 'content-type': 'application/json' })
      for (const [name, value] of Object.entries(this.headers ?? {})) {
        secrets.push(value, value.trim()); headerValue(value); headers.set(name, value)
      }
      if (this.apiKey !== undefined) {
        const key = this.apiKey
        secrets.push(key, key.trim()); headerValue(key)
        headers.set(this.auth, this.auth === 'authorization' ? `Bearer ${key}` : key)
      }
      if (this.auth === 'x-api-key') headers.set('anthropic-version', '2023-06-01')
      const endpoint = model === undefined ? this.endpoint : this.endpoint.replace(/%7Bmodel%7D|\{model\}/i, encodeURIComponent(model))
      const response = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(body), signal, redirect: 'manual' })
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        throw httpError(response.status)
      }
      if (!response.body || response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'text/event-stream') {
        await response.body?.cancel().catch(() => {})
        throw invalid(MSG.nativeNotSse)
      }
      for await (const data of readSse(response.body, signal)) {
        let value: unknown
        try { value = JSON.parse(data) } catch { throw invalid(MSG.nativeInvalidJson) }
        if (!object(value)) throw invalid(MSG.nativeEventNotObject)
        checkAbort(signal)
        yield value
        checkAbort(signal)
      }
    } catch (error) {
      checkAbort(signal)
      const message = redact(error instanceof Error ? error.message : String(error), secrets)
      if (error instanceof ConfigError) throw new ConfigError(message)
      if (error instanceof ProviderError) throw new ProviderError(error.code, message, error.retryable, { retryAfterMs: error.retryAfterMs, status: error.status })
      const network = /fetch failed|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|terminated/i.test(message)
      throw new ProviderError(network ? 'unavailable' : 'unknown', message, network)
    }
  }
}

async function* readSse(body: ReadableStream<Uint8Array>, signal: AbortSignal): AsyncIterable<string> {
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let buffer = ''
  let data: string[] = []
  const abort = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', abort, { once: true })
  try {
    while (true) {
      checkAbort(signal)
      const { value, done } = await reader.read()
      checkAbort(signal)
      try { buffer += decoder.decode(value, { stream: !done }) } catch { throw invalid(MSG.invalidUtf8) }
      let match: RegExpExecArray | null
      while ((match = /\r\n|\r|\n/.exec(buffer))) {
        checkAbort(signal)
        if (!done && match[0] === '\r' && match.index === buffer.length - 1) break
        const line = buffer.slice(0, match.index)
        buffer = buffer.slice(match.index + match[0].length)
        if (line === '') {
          if (data.length) yield data.join('\n')
          data = []
        } else if (line === 'data' || line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''))
      }
      if (done) return
    }
  } finally {
    signal.removeEventListener('abort', abort)
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

export function* checked(events: ModelEvent[], signal: AbortSignal): Generator<ModelEvent> {
  for (const event of events) { checkAbort(signal); yield event; checkAbort(signal) }
}
export function object(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
export function invalid(reason: string): ProviderError { return new ProviderError('invalid_stream', MSG.providerStreamInvalid(reason), false) }
export function checkAbort(signal: AbortSignal): void { if (signal.aborted) throw new DOMException(MSG.requestAborted, 'AbortError') }
export function text(value: unknown): string { if (typeof value !== 'string') throw invalid(MSG.missingString); return value }
export function tokens(value: unknown): number { if (!Number.isSafeInteger(value) || (value as number) < 0) throw invalid(MSG.invalidUsage); return value as number }
export function argumentsObject(value: unknown): Record<string, unknown> {
  if (!object(value)) throw invalid(MSG.toolArgumentsNotObject)
  return value
}
export function parseArguments(value: string): Record<string, unknown> {
  try { return argumentsObject(JSON.parse(value)) } catch { throw invalid(MSG.incompleteToolArgsJson) }
}
export function validateModel(model: string): void { if (typeof model !== 'string' || !model.trim()) throw new ConfigError(MSG.emptyModel) }
export function httpError(status: number): ProviderError {
  return new ProviderError(status === 401 || status === 403 ? 'auth' : status === 429 ? 'rate_limit' : status >= 500 ? 'server' : status === 404 ? 'model_not_found' : 'unknown', `Provider HTTP ${status}`, status === 429 || status >= 500, { status })
}
function headerValue(value: string): void { if (/[^\t\x20-\x7e\x80-\xff]/.test(value)) throw new ConfigError(MSG.invalidHeaderValue) }
