import type { ModelMessage, ModelUsage, ProviderAdapter } from './model.ts'
import type { GatewayEvent, GatewayResult } from './events.ts'
import type { RunState, Decision } from '../agent/run-state.ts'
import type { Limits, Retry } from '../config/limits.ts'
import type { Loop } from '../loop/loop.ts'
import type { Compaction } from '../agent/compaction.ts'
import type { ContextUsage } from '../agent/context-usage.ts'
import type { ClientTool, Tool, ToolHooks, ToolOverride } from '../tools/tool.ts'

export interface GatewayOptions<C> extends ToolHooks<C> {
  model: string
  provider: ProviderAdapter
  /** System prompt, built for every turn and never part of `messages`. */
  instructions?: string | ((ctx: C) => string | Promise<string>)
  /** One without `execute` is run by the client, see `ClientTool`. */
  tools?: readonly (Tool<C> | ClientTool)[]
  /** Replaces parts of tools, by their names. A name without a tool is an error. */
  overrides?: Readonly<Record<string, ToolOverride<C>>>
  /**
   * Save `state` in place of the last one. It is awaited when the model asks for a tool with the effect `write`, so that a crash while a user
   * is being asked loses nothing, and again right before and after that tool runs. When it throws, the turn ends and no tool runs any more. After a crash go on with `{ state, decisions: [] }`: a tool that was running then is not run again but `pending`
   * with the reason `unknown-outcome`. Drop the state at the end of the turn, `suspended` has one of its own. Unset: nothing of the kind.
   */
  onCheckpoint?(state: RunState, ctx: C, signal: AbortSignal): Promise<void>
  /**
   * The conversation so far: after each result of a tool, also of one that only reads, right before a tool with the effect `write` runs, and
   * after each message of `takeMessages`. Keep the last one: when the turn breaks off, add the next question to it and pass it as `messages`.
   * The model then learns which calls did not run, and of which nobody knows what they did. It is a copy, without what `loop` tells the model.
   * To go on with the same turn after a crash you need `onCheckpoint`. When it throws, the turn ends.
   */
  onProgress?(messages: ModelMessage[], ctx: C): void
  /** With `loop` the defaults are 30 rounds, which count the requests of every phase, and 100 tool calls. */
  limits?: Limits
  /**
   * Makes the model plan, work, and prove its answer before the user sees it. Costs at least two more requests for each task, and the text of
   * the answer comes in one piece. Unset: the first answer is the answer.
   */
  loop?: Loop<C>
  /** Keeps long conversations within the context window of the model. Unset: the history is sent as it is, however long. */
  compaction?: Compaction<C>
  /** `false` turns it off. */
  retry?: false | Retry
  /** @deprecated Use `limits.maxRounds`. */
  maxRounds?: number
}

/** What the user writes while a turn runs. */
export type AddedMessage = Pick<Extract<ModelMessage, { role: 'user' }>, 'content' | 'images'>

export interface Listening {
  /**
   * What the user has written since the last call, oldest first, for a turn that shall hear them while it works. It is asked before the
   * requests to the model that follow the first one, and never while a tool runs. Remove from your queue what you return: the turn has it then,
   * and an event `user-message` says so. With `onCheckpoint` the state is saved right after. A turn that is about to end, or has little left of
   * its limits, does not ask any more. So look into the queue after `done`, and begin a new turn with what is still there. When it throws, the
   * turn ends.
   */
  takeMessages?(): readonly AddedMessage[] | Promise<readonly AddedMessage[]>
}

export interface TurnInput<C> extends Listening {
  /** The conversation so far, ending with the new user message. It is copied, never changed. */
  messages: readonly ModelMessage[]
  /** Handed to tools and `instructions` as it is, never to the model. */
  context: C
  signal?: AbortSignal
}

export interface ResumeInput<C> extends Listening {
  /** Of `suspended` or `onCheckpoint`. Only one request may go on with it: take it out of your store in the same step as you read it. */
  state: RunState
  /** For the calls in `pending`. The turn is suspended again while one is missing. */
  decisions: readonly Decision[]
  /** Build it anew from the request at hand. */
  context: C
  signal?: AbortSignal
}

export type RunInput<C> = TurnInput<C> | ResumeInput<C>

export interface CompactInput {
  /** The conversation so far, such as `messages` of the last `done`. It is copied, never changed. */
  messages: readonly ModelMessage[]
  /** What the summary must not miss, in the words of the user. */
  focus?: string
  signal?: AbortSignal
}

export interface CompactResult {
  /** The summary and the last exchange. The same as before when there is nothing to summarize, or when a summary would not be shorter. */
  messages: ModelMessage[]
  summarized: boolean
  /** Estimates for the messages alone, without instructions and tools. */
  beforeTokens: number
  afterTokens: number
  usage: ModelUsage
}

export interface Gateway<C> {
  /** Ends with `done` or `suspended`. Throws when the turn cannot go on; then there is neither. */
  stream(input: RunInput<C>): AsyncGenerator<GatewayEvent>
  /** A single question without a history. */
  stream(input: string, ctx: C, signal?: AbortSignal): AsyncGenerator<GatewayEvent>
  /** Reads the stream to its end and returns the last event. It is `suspended` only with `ask` or a `ClientTool`. */
  run(input: RunInput<C>): Promise<GatewayResult>
  /** Summarizes the conversation now, between two turns. It needs no `compaction` option. Throws when the model fails. */
  compact(input: CompactInput): Promise<CompactResult>
  /**
   * What fills the context window: instructions, tools and conversation, for a display. It builds the instructions but asks no model.
   * `totalTokens`: what the provider reported last, input and output together. It is shared out among the parts; without it the total is an
   * estimate too.
   */
  contextUsage(input: Omit<TurnInput<C>, 'signal'> & { totalTokens?: number }): Promise<ContextUsage>
}
