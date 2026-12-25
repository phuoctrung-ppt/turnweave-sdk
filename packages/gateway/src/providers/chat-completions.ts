import { PROVIDER_MESSAGES as MSG } from "../messages/providers.js";
import {
  ProviderError,
  type ModelEvent,
  type ModelMessage,
  type ModelRequest,
  type ModelUsage,
  type ProviderAdapter,
} from "../contracts/model.js";
import { ConfigError } from "../config/schema.js";
import { redact } from "../config/secrets.js";
import { appendToolDelta, toToolCall, type PendingToolCall } from "../agent/tool-call.js";
import { incompatibleHistory, providerState } from "./provider-state.js";

export interface ChatCompletionsAdapterOptions {
  /** Exact completion URL, or an explicit relative path resolved against baseUrl. No path is inferred. */
  endpoint: string;
  baseUrl?: string;
  apiKey?: string;
  /** Literal headers supplied by trusted application configuration. */
  headers?: Record<string, string>;
  /**
   * Asks for token counts with `stream_options`, without which OpenAI and Ollama report none. Turn it off for a server that refuses
   * the field. Default: true.
   */
  includeUsage?: boolean;
}

export class ChatCompletionsAdapter implements ProviderAdapter {
  private readonly endpoint: string;
  private readonly apiKey?: string;
  private readonly headers: Record<string, string>;
  private readonly includeUsage: boolean;

  constructor(options: ChatCompletionsAdapterOptions) {
    this.endpoint = resolveEndpoint(options);
    this.includeUsage = options.includeUsage ?? true;
    if (options.apiKey !== undefined) {
      if (typeof options.apiKey !== "string" || !options.apiKey.trim())
        throw new ConfigError(MSG.emptyApiKey);
      validateHeaderValue(options.apiKey);
    }
    this.apiKey = options.apiKey;
    this.headers = {};
    const names = new Set<string>();
    for (const [name, value] of Object.entries(options.headers ?? {})) {
      const lower = name.toLowerCase();
      if (
        !/^[!#$%&'*+.^_`|~\w-]+$/.test(name) ||
        names.has(lower) ||
        /^(authorization|proxy-authorization|cookie|host|content-type|accept|content-length|transfer-encoding|connection|upgrade|trailer|te|expect)$/.test(
          lower,
        )
      ) {
        throw new ConfigError(MSG.invalidHeader);
      }
      names.add(lower);
      if (typeof value !== "string")
        throw new ConfigError(MSG.headerMustBeString);
      validateHeaderValue(value);
      this.headers[name] = value;
    }
  }

  async *stream(
    request: ModelRequest,
    signal: AbortSignal,
  ): AsyncIterable<ModelEvent> {
    const secrets: string[] = [];
    try {
      checkAbort(signal);
      if (typeof request.model !== "string" || !request.model.trim())
        throw new ConfigError(MSG.emptyModel);
      const headers = new Headers({
        "Content-Type": "application/json",
        Accept: "text/event-stream",
      });
      for (const [name, value] of Object.entries(this.headers)) {
        secrets.push(value, value.trim());
        validateHeaderValue(value);
        headers.set(name, value);
      }
      if (this.apiKey !== undefined) {
        const key = this.apiKey;
        secrets.push(key, key.trim());
        validateHeaderValue(key);
        headers.set("Authorization", `Bearer ${key}`);
      }

      const isCloudFlare = new URL(this.endpoint).hostname.endsWith(
        ".cloudflare.com",
      );

      const response = await fetch(
        isCloudFlare ? this.endpoint + `/${request.model}` : this.endpoint,
        {
          method: "POST",
          headers,
          signal,
          redirect: "manual",
          body: JSON.stringify({
            model: request.model,
            messages: request.messages.map((message) => toChatMessage(message, this.endpoint)),
            ...(request.tools.length > 0 && {
              tools: request.tools.map((tool) => ({
                type: "function",
                function: {
                  name: tool.name,
                  description: tool.description,
                  parameters: tool.inputSchema,
                },
              })),
            }),
            stream: true,
            ...(this.includeUsage && { stream_options: { include_usage: true } }),
            ...(request.temperature !== undefined && {
              temperature: request.temperature,
            }),
            ...(request.maxOutputTokens !== undefined && {
              max_tokens: request.maxOutputTokens,
            }),
            ...(request.reasoningEffort && {
              reasoning_effort: request.reasoningEffort,
            }),
          }),
        },
      );
      if (!response.ok)
        throw httpError(response.status, await errorBodyDetail(response), parseRetryAfter(response.headers.get("retry-after")));
      if (
        !response.body ||
        response.headers
          .get("content-type")
          ?.split(";")[0]
          .trim()
          .toLowerCase() !== "text/event-stream"
      ) {
        await response.body?.cancel().catch(() => {});
        throw invalidStream(MSG.gatewayNotSse);
      }

      const calls = new Map<number, PendingCall>();
      let finished = false;
      // finish_reason "length": the reply hit the output cap, so tool arguments may be cut short.
      let truncated = false;
      // Read from the closing chunk: gateways put placeholder names on keep-alive chunks.
      let servedModel: string | undefined;
      // Some services, such as DeepSeek, refuse later requests in which the thoughts of a reply are missing.
      let reasoning = "";
      let text = "";
      const said = new Map<string, PendingToolCall>();
      const end = (): ModelEvent => ({
        type: "end",
        ...(truncated && { truncated }),
        ...(servedModel && { servedModel }),
        ...(reasoning && {
          providerState: providerState(PROVIDER, this.endpoint, request.model, { reasoning }, text,
            truncated ? [] : [...said.values()].map((call) => toToolCall(call).call)),
        }),
      });
      for await (const data of readSse(response.body, signal)) {
        checkAbort(signal);
        if (data === "[DONE]") {
          if (!finished) throw invalidStream(MSG.missingFinishReason);
          yield end();
          return;
        }
        let chunk: unknown;
        try {
          chunk = JSON.parse(data);
        } catch {
          throw invalidStream(MSG.invalidSseJson);
        }
        if (
          isObject(chunk) &&
          chunk.response === "" &&
          !Array.isArray(chunk.choices)
        ) {
          if (!isObject(chunk.usage)) throw invalidStream(MSG.invalidUsage);
          const usage = parseUsage(chunk.usage);
          if (Object.keys(usage).length > 0) yield { type: "usage", usage };
          yield end();
          return;
        }
        const failure = streamError(chunk);
        if (failure) throw failure;
        if (!isObject(chunk) || !Array.isArray(chunk.choices)) {
          throw invalidStream(MSG.invalidChunk);
        }
        if (chunk.choices.length > 1) throw invalidStream(MSG.multipleChoices);
        for (const choice of chunk.choices) {
          if (
            finished ||
            !isObject(choice) ||
            choice.index !== 0 ||
            !isObject(choice.delta)
          ) {
            throw invalidStream(MSG.invalidChoiceOrder);
          }
          const delta = choice.delta;
          if (typeof delta.reasoning_content === "string") reasoning += delta.reasoning_content;
          if (delta.content !== undefined && delta.content !== null) {
            if (typeof delta.content !== "string")
              throw invalidStream(MSG.contentNotString);
            if (delta.content) {
              text += delta.content;
              yield { type: "text-delta", text: delta.content };
              checkAbort(signal);
            }
          }
          if (delta.tool_calls !== undefined && delta.tool_calls !== null) {
            if (!Array.isArray(delta.tool_calls))
              throw invalidStream(MSG.toolCallsNotArray);
            for (const call of delta.tool_calls) {
              const event = toolDelta(call, calls);
              appendToolDelta(said, event);
              yield event;
              checkAbort(signal);
            }
          }
          // Legacy function_call has no stable call ID and cannot satisfy ProviderAdapter.
          if (delta.function_call !== undefined)
            throw invalidStream(MSG.legacyFunctionCallWithoutId);
          if (
            choice.finish_reason !== undefined &&
            choice.finish_reason !== null
          ) {
            if (
              typeof choice.finish_reason !== "string" ||
              !choice.finish_reason
            )
              throw invalidStream(MSG.invalidFinishReason);
            truncated = choice.finish_reason === "length";
            if (typeof chunk.model === "string") servedModel = chunk.model;
            finished = true;
          }
        }
        if (chunk.usage !== undefined && chunk.usage !== null) {
          if (!isObject(chunk.usage)) throw invalidStream(MSG.invalidUsage);
          const usage = parseUsage(chunk.usage);
          if (Object.keys(usage).length > 0) yield { type: "usage", usage };
        }
      }
      throw invalidStream(MSG.endedBeforeDone);
    } catch (error) {
      if (signal.aborted)
        throw new DOMException(MSG.requestAborted, "AbortError");
      if (error instanceof ConfigError)
        throw new ConfigError(redact(error.message, secrets));
      throw normalizeError(error, secrets);
    }
  }
}

const PROVIDER = "chat-completions";

/** The thoughts behind a message, for the service they came from. Others neither need them nor should see them. */
function reasoningOf(message: ModelMessage, endpoint: string): string | undefined {
  const state = message.role === "assistant" ? message.providerState : undefined;
  if (!state) return undefined;
  if (state.version !== 1 || state.provider !== PROVIDER || !isObject(state.data) || typeof state.data.reasoning !== "string")
    throw incompatibleHistory();
  return state.endpoint === endpoint ? state.data.reasoning : undefined;
}

function toChatMessage(message: ModelMessage, endpoint: string) {
  const reasoning = reasoningOf(message, endpoint);
  if (message.role === "tool")
    return {
      role: "tool",
      content: message.content,
      tool_call_id: message.toolCallId,
    };
  const images = message.role === "user" ? message.images?.filter((image) => image.data !== undefined) : undefined;
  if (images?.length)
    return {
      role: message.role,
      content: [
        { type: "text", text: message.content },
        ...images.map((image) => ({
          type: "image_url",
          image_url: { url: `data:${image.mediaType};base64,${image.data}` },
        })),
      ],
    };
  return {
    role: message.role,
    content: message.content,
    ...(reasoning !== undefined && { reasoning_content: reasoning }),
    ...(message.role === "assistant" &&
      message.toolCalls?.length && {
        tool_calls: message.toolCalls.map((call) => ({
          id: call.id,
          type: "function",
          function: {
            name: call.name,
            arguments: JSON.stringify(call.arguments),
          },
        })),
      }),
  };
}

interface PendingCall {
  id: string;
  name: string;
}

function toolDelta(raw: unknown, calls: Map<number, PendingCall>): Extract<ModelEvent, { type: "tool-call-delta" }> {
  if (
    !isObject(raw) ||
    !Number.isSafeInteger(raw.index) ||
    (raw.index as number) < 0 ||
    !isObject(raw.function) ||
    (raw.type !== undefined && raw.type !== "function")
  ) {
    throw invalidStream(MSG.invalidToolCall);
  }
  const index = raw.index as number;
  let call = calls.get(index);
  if (!call) {
    if (
      typeof raw.id !== "string" ||
      !raw.id.trim() ||
      typeof raw.function.name !== "string" ||
      !raw.function.name.trim()
    ) {
      throw invalidStream(MSG.firstToolCallMissingId);
    }
    if ([...calls.values()].some((call) => call.id === raw.id))
      throw invalidStream(MSG.duplicateToolCallId);
    call = { id: raw.id, name: raw.function.name };
    calls.set(index, call);
  } else if (
    (raw.id !== undefined && raw.id !== call.id) ||
    (raw.function.name !== undefined && raw.function.name !== call.name)
  ) {
    throw invalidStream(MSG.toolCallIdentityChanged);
  }
  const fragment = raw.function.arguments;
  if (fragment !== undefined && typeof fragment !== "string")
    throw invalidStream(MSG.toolArgsDeltaNotString);
  return {
    type: "tool-call-delta",
    id: call.id,
    ...(raw.function.name !== undefined && { name: call.name }),
    ...(fragment !== undefined && { argumentsDelta: fragment }),
  };
}

async function* readSse(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): AsyncIterable<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "";
  let data: string[] = [];
  const abort = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", abort, { once: true });
  try {
    while (true) {
      checkAbort(signal);
      const { value, done } = await reader.read();
      checkAbort(signal);
      try {
        buffer += decoder.decode(value, { stream: !done });
      } catch {
        throw invalidStream(MSG.invalidUtf8);
      }
      let match: RegExpExecArray | null;
      while ((match = /\r\n|\r|\n/.exec(buffer))) {
        checkAbort(signal);
        // Wait for a possible LF in the next byte chunk.
        if (!done && match[0] === "\r" && match.index === buffer.length - 1)
          break;
        const line = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        if (line === "") {
          if (data.length) yield data.join("\n");
          data = [];
        } else if (line === "data" || line.startsWith("data:")) {
          data.push(line.slice(5).replace(/^ /, ""));
        }
      }
      if (done) return;
    }
  } finally {
    signal.removeEventListener("abort", abort);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function resolveEndpoint(options: ChatCompletionsAdapterOptions): string {
  try {
    if (typeof options.endpoint !== "string" || !options.endpoint.trim())
      throw new Error();
    if (options.baseUrl !== undefined) validateUrl(new URL(options.baseUrl));
    const url = new URL(options.endpoint, options.baseUrl);
    validateUrl(url);
    return url.href;
  } catch {
    throw new ConfigError(MSG.endpointMustBeHttp);
  }
}

function validateUrl(url: URL): void {
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.hash
  )
    throw new Error();
}

function validateHeaderValue(value: string): void {
  if (/[^\t\x20-\x7e\x80-\xff]/.test(value))
    throw new ConfigError(MSG.invalidHeaderValue);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkAbort(signal: AbortSignal): void {
  if (signal.aborted) throw new DOMException(MSG.requestAborted, "AbortError");
}

function invalidStream(reason: string): ProviderError {
  return new ProviderError(
    "invalid_stream",
    MSG.invalidChatStream(reason),
    false,
  );
}

/** How servers say that a request does not fit the model. There is no common code for it. */
const TOO_LONG = /context[ _](length|window|size)|maximum context|(prompt|input|request) is too long|too many (input )?tokens/i;

function httpError(status: number, detail?: string, retryAfterMs?: number): ProviderError {
  const message = MSG.chatHttpError(status, detail);
  if (status === 401 || status === 403)
    return new ProviderError("auth", message, false, { status });
  if (status === 404)
    return new ProviderError("model_not_found", message, false, { status });
  if (status === 429) return new ProviderError("rate_limit", message, true, { retryAfterMs, status });
  if (status === 413 || (status === 400 && detail && TOO_LONG.test(detail)))
    return new ProviderError("context_exceeded", message, false, { status });
  if (status >= 500) return new ProviderError("server", message, true, { retryAfterMs, status });
  return new ProviderError("unknown", message, false, { status });
}

/** Parses an HTTP Retry-After value (seconds or HTTP date) into milliseconds. */
function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | undefined {
  if (!value) return undefined
  const trimmed = value.trim()
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Math.round(Number(trimmed) * 1000)
  const at = Date.parse(trimmed)
  return Number.isNaN(at) ? undefined : Math.max(0, at - now)
}

const ERROR_DETAIL_LIMIT = 300;
const ERROR_BODY_LIMIT = 16 * 1024;

/**
 * OpenAI-compatible gateways (LiteLLM, OpenRouter, vLLM, routers) report upstream
 * failures as `{"error": {...}}`, also mid-stream after HTTP 200. Only the structured
 * message is surfaced, flattened and bounded; normalizeError redacts configured secrets.
 */
function gatewayDetail(error: unknown): string {
  const raw = isObject(error) ? error.message : error;
  const text = typeof raw === "string" ? raw.replace(/[\u0000-\u001f\u007f]+/g, " ").trim() : "";
  if (!text) return MSG.gatewayErrorWithoutMessage;
  return text.length > ERROR_DETAIL_LIMIT ? `${text.slice(0, ERROR_DETAIL_LIMIT)}…` : text;
}

function streamError(chunk: unknown): ProviderError | undefined {
  if (!isObject(chunk) || chunk.error === undefined || chunk.error === null) return undefined;
  const error = chunk.error;
  const message = MSG.gatewayStreamError(gatewayDetail(error));
  const fields = isObject(error) ? [error.code, error.type, error.status] : [];
  const status = fields.find((value): value is number => typeof value === "number" && Number.isInteger(value));
  const options = status !== undefined && status >= 400 && status < 600 ? { status } : undefined;
  const label = fields.filter((value): value is string => typeof value === "string").join(" ").toLowerCase();
  if (status === 401 || status === 403 || /auth|api_key|permission|unauthori[sz]ed|forbidden/.test(label))
    return new ProviderError("auth", message, false, options);
  if (status === 404 || /model_not_found|not_found/.test(label))
    return new ProviderError("model_not_found", message, false, options);
  if (/context_length_exceeded/.test(label) || ((status === undefined || status === 400) && TOO_LONG.test(message)))
    return new ProviderError("context_exceeded", message, false, options);
  if (status === 429 || /rate_limit|quota|too_many/.test(label))
    return new ProviderError("rate_limit", message, true, options);
  if ((status !== undefined && status >= 500) || /server_error|overloaded|unavailable|timeout|internal/.test(label))
    return new ProviderError("server", message, true, options);
  return new ProviderError("unknown", message, false, options);
}

/** Structured `error.message` from a bounded JSON error body; raw text bodies are never echoed. */
async function errorBodyDetail(response: Response): Promise<string | undefined> {
  const body = response.body;
  if (!body) return undefined;
  const reader = body.getReader();
  try {
    if (!/\bjson\b/i.test(response.headers.get("content-type") ?? "")) return undefined;
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (size < ERROR_BODY_LIMIT) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
    if (size >= ERROR_BODY_LIMIT) return undefined;
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return isObject(parsed) && parsed.error !== undefined && parsed.error !== null ? gatewayDetail(parsed.error) : undefined;
  } catch {
    return undefined;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function normalizeError(error: unknown, secrets: string[]): ProviderError {
  const message = redact(
    error instanceof Error ? error.message : String(error),
    secrets,
  );
  // Never retain raw causes: transport errors may contain request headers or credentials.
  if (error instanceof ProviderError)
    return new ProviderError(error.code, message, error.retryable, { retryAfterMs: error.retryAfterMs, status: error.status });
  if (
    /fetch failed|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|terminated/i.test(
      message,
    )
  ) {
    return new ProviderError("unavailable", message, true);
  }
  return new ProviderError("unknown", message, false);
}

/** Reads token counts, including cached input: DeepSeek reports
 * `prompt_cache_hit_tokens`, OpenAI `prompt_tokens_details.cached_tokens`. */
function parseUsage(raw: Record<string, unknown>): ModelUsage {
  const count = (value: unknown): number | undefined => {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
      throw invalidStream(MSG.invalidTokenUsage);
    return value;
  };
  const details = isObject(raw.prompt_tokens_details) ? raw.prompt_tokens_details : {};
  const inputTokens = count(raw.prompt_tokens);
  const outputTokens = count(raw.completion_tokens);
  const cacheReadInputTokens = count(raw.prompt_cache_hit_tokens) ?? count(details.cached_tokens);
  return {
    ...(inputTokens !== undefined && { inputTokens }),
    ...(outputTokens !== undefined && { outputTokens }),
    ...(cacheReadInputTokens !== undefined && { cacheReadInputTokens }),
  };
}
