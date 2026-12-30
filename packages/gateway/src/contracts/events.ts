import type { ModelMessage, ModelUsage } from './model.ts'
import type { RunState, Pending } from '../agent/run-state.ts'
import type { Evidence, LoopPhase, TaskContract } from '../loop/loop.ts'
import type { AddedMessage } from './gateway.ts'

export type GatewayEvent =
  /** `round`: the model request it came from, counted from 1. Text of a round that calls tools is a remark, not the answer. */
  | { type: 'text-delta'; text: string; round: number }
  | { type: 'tool-call'; id: string; name: string }
  /**
   * `ok`: false when the call was wrong or refused, or the tool failed. The model was told and may go on.
   * `data`: what the tool returned for the host.
   */
  | { type: 'tool-result'; id: string; name: string; ok: boolean; data?: unknown }
  /**
   * The history got shorter, see `compaction`. Tokens are estimates for the whole request.
   * `summarized`: older messages gave way to a summary. Otherwise only long results of older tool calls were removed.
   */
  | { type: 'compaction'; summarized: boolean; beforeTokens: number; afterTokens: number }
  /** As the provider reports it, possibly several times per `round`, but not for a summary. The total stands in `done`. */
  | { type: 'usage'; usage: ModelUsage; round: number }
  /** The turn has taken over a message of `takeMessages`, and the model sees it from now on. */
  | ({ type: 'user-message' } & AddedMessage)
  /** Only with `loop`: what the turn does from now on. */
  | { type: 'phase'; phase: LoopPhase }
  /** Only with `loop`: how the model understood the request. It comes again when a message of `takeMessages` changed it. */
  | { type: 'contract'; contract: TaskContract }
  /** Only with `loop`: an answer that is not shown, and why. The model goes on, unless there were too many. */
  | { type: 'held-back'; text: string; issues: string[] }
  /**
   * Instead of `done`: the turn waits for a person or a client. Store `state`, end the request, and go on with `{ state, decisions }` when
   * the answers are there, in any process. Calls that stand behind an open one wait too, so that everything runs in the order of the model.
   */
  | {
      type: 'suspended'
      /** What the model said along with its calls. */
      text: string
      /** For your server only. */
      state: RunState
      /**
       * The conversation as if nobody ever answered. Save it like that of `done`: when the user asks something else, go on with it and drop
       * `state`. When `state` is resumed instead, the `messages` of its end replace it.
       */
      messages: ModelMessage[]
      /** What to show to the user or hand to the client. */
      pending: Pending[]
      /** Of the turn so far. `done` counts it again. */
      usage: ModelUsage
    }
  | {
      type: 'done'
      /** The answer: the text of the last round. */
      text: string
      /**
       * The whole conversation without the instructions. Save it, add the next user message, and pass it to the next turn. After a
       * `compaction` it is the shorter one: to show the user everything, keep a record of your own.
       */
      messages: ModelMessage[]
      /** Of all rounds together, and of summaries. Input or output tokens are missing when a round did not report them. */
      usage: ModelUsage
      /**
       * Only with `loop`. `verified`: the answer holds against contract and evidence. `blocked`: it claims no result, but asks for something
       * or says what prevents the task. `unfinished`: the turn ran out of rounds or tool calls, and nobody verified what the answer says about
       * it. `answered`: there was nothing to verify.
       */
      outcome?: 'verified' | 'blocked' | 'answered' | 'unfinished'
      /** Only with `loop`: the calls that the answer may rest on. */
      evidence?: Evidence[]
      /**
       * Only with the outcome `verified`, and only when there is something: what the user asked for and no tool could show, such as whether they
       * like the result. In the words of the model, for the user. Show it, because `verified` says nothing about it.
       */
      unproven?: string[]
    }

export type GatewayResult = Extract<GatewayEvent, { type: 'done' | 'suspended' }>
