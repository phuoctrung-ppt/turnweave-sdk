import type { ModelToolSpec, ToolCall } from '../contracts/model.js'

export interface ToolResult {
  /** What the model reads. */
  content: string
  /** For the host only: stands in the `tool-result` event, never in a message or a request. */
  data?: unknown
  /** The tool did not do what was asked. `content` tells the model why, in words that it may see. */
  isError?: boolean
}

/** A string is short for `{ content }`. */
export type ToolOutput = string | ToolResult

/** Only register trusted handlers. */
export interface Tool<C> extends ModelToolSpec {
  /**
   * What you declare, not something that is enforced. A tool that changes anything is `write`: a gateway takes it only together with
   * `authorize`, which decides on every call.
   */
  effect: 'read' | 'write'
  execute(input: Record<string, unknown>, ctx: C, signal: AbortSignal): Promise<ToolOutput>
}

export interface ReadTool<C> extends Tool<C> {
  effect: 'read'
}

/** What replaces parts of a tool. Fields that are left out or undefined stay as they are. */
export type ToolOverride<C> = Partial<Omit<Tool<C>, 'name'>>

/** `ask` refuses the call too, as long as a turn cannot wait for an approval. The reason of `deny` is for the model to read. */
export type Verdict = 'allow' | 'ask' | { deny: string }

/**
 * Every hook gets a copy of the call: only what it returns has an effect. One that throws keeps the tool, or its result, from the model
 * and is reported to `onToolError`.
 */
export interface ToolHooks<C> {
  /** Changes the arguments, which are checked and authorized afterwards, or answers in place of the tool. Not called for a wrong call. */
  beforeTool?(call: ToolCall, ctx: C, signal: AbortSignal): Promise<{ arguments: Record<string, unknown> } | { output: ToolOutput } | void>
  /**
   * Decides on the call as it will run, and also when `beforeTool` answers it. It may take its time, for example to ask the user; only
   * `limits.deadlineMs` and the signal of the turn end the wait. Unset: every registered tool may run, and none may be a `write` tool.
   */
  authorize?(call: ToolCall, tool: Readonly<Tool<C>>, ctx: C, signal: AbortSignal): Verdict | Promise<Verdict>
  /** Returns what counts as the result, for example a shorter or redacted one. A string drops `data` and `isError`. */
  afterTool?(call: ToolCall, result: ToolResult, ctx: C, signal: AbortSignal): Promise<ToolOutput>
  /** Hears why a tool or hook failed. The model and the events only say that it did, because the reason may hold internals. */
  onToolError?(error: unknown, call: ToolCall, ctx: C): void
}
