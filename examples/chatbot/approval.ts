import {
  createGateway,
  type GatewayResult,
  type ModelMessage,
  type ProviderAdapter,
  type RunState,
  type Tool,
} from '@turnweave/gateway'
import type { Principal } from './assistant.ts'

/**
 * `ask` and `decide` must not run at the same time for one conversation: take a
 * lock on `chat` first. Otherwise the last to finish overwrites the other.
 * Replace this with a table in your database. The `chat` key must include the
 * tenant and user.
 */
export interface ChatStore {
  load(chat: string): Promise<ModelMessage[]>
  /** Overwrites both, so a new question discards the turn that is waiting. */
  save(
    chat: string,
    messages: ModelMessage[],
    waiting?: RunState,
  ): Promise<void>
  /**
   * Reads and deletes in one statement, such as `UPDATE ... RETURNING`, so that
   * only one request gets it if the user clicks twice.
   */
  takeWaiting(chat: string, runId: string): Promise<RunState | undefined>
}

export function createOrderDesk(
  provider: ProviderAdapter,
  model: string,
  store: ChatStore,
  cancel: (code: string, user: Principal) => Promise<string>,
) {
  const ordersCancel: Tool<Principal> = {
    name: 'orders_cancel',
    description:
      'Cancel an order by its number. The user is asked to confirm first',
    effect: 'write',
    inputSchema: {
      type: 'object',
      properties: { code: { type: 'string', pattern: '^ORD\\d+$' } },
      required: ['code'],
      additionalProperties: false,
    },
    execute: ({ code }, user) => cancel(String(code), user),
  }
  const ai = createGateway<Principal>({
    model,
    provider,
    instructions: 'You are a sales assistant.',
    tools: [ordersCancel],
    authorize: (_call, tool) => (tool.effect === 'write' ? 'ask' : 'allow'),
  })
  const keyOf = (user: Principal, conversationId: string) =>
    JSON.stringify([user.tenantId, user.userId, conversationId])

  /**
   * Returns the answer or what needs approval to the browser. `state` and
   * `messages` stay on the server.
   */
  async function finish(chat: string, result: GatewayResult) {
    const waiting = result.type === 'suspended' ? result : undefined
    await store.save(chat, result.messages, waiting?.state)
    return {
      text: result.text,
      ...(waiting && { runId: waiting.state.runId, pending: waiting.pending }),
    }
  }

  return {
    async ask(user: Principal, conversationId: string, question: string) {
      const chat = keyOf(user, conversationId)
      const messages: ModelMessage[] = [
        ...(await store.load(chat)),
        { role: 'user', content: question },
      ]
      return finish(chat, await ai.run({ messages, context: user }))
    },

    /**
     * Called when the user clicks a button. `approved` contains the ID of every
     * tool call in `pending`.
     */
    async decide(
      user: Principal,
      conversationId: string,
      runId: string,
      approved: Record<string, boolean>,
    ) {
      const chat = keyOf(user, conversationId)
      const state = await store.takeWaiting(chat, runId)
      // Already decided, or the conversation has moved on.
      if (!state) return undefined
      const decisions = Object.entries(approved).map(([callId, yes]) => ({
        callId,
        type: yes ? ('approve' as const) : ('reject' as const),
      }))
      return finish(chat, await ai.run({ state, decisions, context: user }))
    },
  }
}
