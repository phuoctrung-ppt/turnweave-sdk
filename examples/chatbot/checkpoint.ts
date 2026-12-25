import {
  createGateway,
  type Decision,
  type GatewayResult,
  type ProviderAdapter,
  type RunState,
  type Tool,
} from '@turnweave/gateway'

export interface Turn {
  turnId: string
  tenantId: string
}

/** A table of running turns in your database. */
export interface TurnStore {
  save(turnId: string, state: RunState): Promise<void>
  load(turnId: string): Promise<RunState | undefined>
  remove(turnId: string): Promise<void>
}

export interface Payments {
  /**
   * Stores `key` with the transaction, under a UNIQUE constraint. For an
   * existing key, it returns the earlier result and does not refund again.
   */
  refund(code: string, tenantId: string, key: string): Promise<string>
  /** The result of the transaction with this `key`, if it took place. */
  find(tenantId: string, key: string): Promise<string | undefined>
}

export function createRefundDesk(
  provider: ProviderAdapter,
  model: string,
  store: TurnStore,
  payments: Payments,
) {
  const refund: Tool<Turn> = {
    name: 'orders_refund',
    description: 'Refund an order by its number',
    effect: 'write',
    inputSchema: {
      type: 'object',
      properties: { code: { type: 'string', pattern: '^ORD\\d+$' } },
      required: ['code'],
      additionalProperties: false,
    },
    execute: ({ code }, { tenantId }, _signal, { operationKey }) =>
      payments.refund(String(code), tenantId, operationKey),
  }
  const ai = createGateway<Turn>({
    model,
    provider,
    tools: [refund],
    authorize: () => 'allow', // Replace with your own permission check
    onCheckpoint: (state, { turnId }) => store.save(turnId, state),
  })

  async function finish({ turnId }: Turn, result: GatewayResult) {
    // Save result.messages to the conversation here, before removing the turn.
    await store.remove(turnId)
    return result.text
  }

  return {
    ask: async (turn: Turn, question: string) =>
      finish(
        turn,
        await ai.run({
          messages: [{ role: 'user', content: question }],
          context: turn,
        }),
      ),

    /**
     * Call this for every turn left in the table whose process has died. Only
     * one caller may handle each turn.
     */
    async recover(turn: Turn) {
      const state = await store.load(turn.turnId)
      if (!state) return undefined
      const result = await ai.run({ state, decisions: [], context: turn })
      if (result.type === 'done') return finish(turn, result)
      const decisions = await Promise.all(
        result.pending.map(
          async ({ id: callId, operationKey }): Promise<Decision> => {
            const output = await payments.find(turn.tenantId, operationKey)
            // Run it again if there is no transaction. This is safe because
            // `refund` does not repeat a key.
            return output === undefined
              ? { callId, type: 'approve' }
              : { callId, type: 'result', output }
          },
        ),
      )
      return finish(
        turn,
        await ai.run({ state: result.state, decisions, context: turn }),
      )
    },
  }
}
