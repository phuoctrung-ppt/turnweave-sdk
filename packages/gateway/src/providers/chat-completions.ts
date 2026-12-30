import { PROVIDER_MESSAGES as MSG } from '../messages/providers.ts'
import { type ModelEvent, type ModelRequest, type ProviderAdapter } from '../contracts/model.ts'
import { ConfigError } from '../config/schema.ts'
import { redact } from '../config/secrets.ts'
import { checkAbort, errorBodyDetail, httpError, invalidStream, normalizeError, parseRetryAfter } from './chat/errors.ts'
import { chatStream } from './chat/stream.ts'
import { requestBody } from './chat/request.ts'

export interface ChatCompletionsAdapterOptions {
  /** Exact completion URL, or an explicit relative path resolved against baseUrl. No path is inferred. */
  endpoint: string
  baseUrl?: string
  apiKey?: string
  /** Literal headers supplied by trusted application configuration. */
  headers?: Record<string, string>
  /**
   * Asks for token counts with `stream_options`, without which OpenAI and Ollama report none. Turn it off for a server that refuses
   * the field. Default: true.
   */
  includeUsage?: boolean
}

export class ChatCompletionsAdapter implements ProviderAdapter {
  private readonly endpoint: string
  private readonly apiKey?: string
  private readonly headers: Record<string, string>
  private readonly includeUsage: boolean

  constructor(options: ChatCompletionsAdapterOptions) {
    this.endpoint = resolveEndpoint(options)
    this.includeUsage = options.includeUsage ?? true
    if (options.apiKey !== undefined) {
      if (typeof options.apiKey !== 'string' || !options.apiKey.trim()) throw new ConfigError(MSG.emptyApiKey)
      validateHeaderValue(options.apiKey)
    }
    this.apiKey = options.apiKey
    this.headers = {}
    const names = new Set<string>()
    for (const [name, value] of Object.entries(options.headers ?? {})) {
      const lower = name.toLowerCase()
      if (
        !/^[!#$%&'*+.^_`|~\w-]+$/.test(name) ||
        names.has(lower) ||
        /^(authorization|proxy-authorization|cookie|host|content-type|accept|content-length|transfer-encoding|connection|upgrade|trailer|te|expect)$/.test(
          lower,
        )
      ) {
        throw new ConfigError(MSG.invalidHeader)
      }
      names.add(lower)
      if (typeof value !== 'string') throw new ConfigError(MSG.headerMustBeString)
      validateHeaderValue(value)
      this.headers[name] = value
    }
  }

  async *stream(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelEvent> {
    const secrets: string[] = []
    try {
      checkAbort(signal)
      if (typeof request.model !== 'string' || !request.model.trim()) throw new ConfigError(MSG.emptyModel)
      const headers = new Headers({
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      })
      for (const [name, value] of Object.entries(this.headers)) {
        secrets.push(value, value.trim())
        validateHeaderValue(value)
        headers.set(name, value)
      }
      if (this.apiKey !== undefined) {
        const key = this.apiKey
        secrets.push(key, key.trim())
        validateHeaderValue(key)
        headers.set('Authorization', `Bearer ${key}`)
      }

      const isCloudFlare = new URL(this.endpoint).hostname.endsWith('.cloudflare.com')

      const response = await fetch(isCloudFlare ? this.endpoint + `/${request.model}` : this.endpoint, {
        method: 'POST',
        headers,
        signal,
        redirect: 'manual',
        body: requestBody(request, this.endpoint, this.includeUsage),
      })
      if (!response.ok) throw httpError(response.status, await errorBodyDetail(response), parseRetryAfter(response.headers.get('retry-after')))
      if (!response.body || response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'text/event-stream') {
        await response.body?.cancel().catch(() => {})
        throw invalidStream(MSG.gatewayNotSse)
      }

      yield* chatStream(response.body, request, this.endpoint, signal)
    } catch (error) {
      if (signal.aborted) throw new DOMException(MSG.requestAborted, 'AbortError')
      if (error instanceof ConfigError) throw new ConfigError(redact(error.message, secrets))
      throw normalizeError(error, secrets)
    }
  }
}

function resolveEndpoint(options: ChatCompletionsAdapterOptions): string {
  try {
    if (typeof options.endpoint !== 'string' || !options.endpoint.trim()) throw new Error()
    if (options.baseUrl !== undefined) validateUrl(new URL(options.baseUrl))
    const url = new URL(options.endpoint, options.baseUrl)
    validateUrl(url)
    return url.href
  } catch {
    throw new ConfigError(MSG.endpointMustBeHttp)
  }
}

function validateUrl(url: URL): void {
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) throw new Error()
}

function validateHeaderValue(value: string): void {
  if (/[^\t\x20-\x7e\x80-\xff]/.test(value)) throw new ConfigError(MSG.invalidHeaderValue)
}
