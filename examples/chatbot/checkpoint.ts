import { createGateway, type Decision, type GatewayResult, type ProviderAdapter, type RunState, type Tool } from '@turnweave/gateway'

export interface Turn {
  turnId: string
  tenantId: string
}

/** Bảng các lượt đang chạy trong database của bạn. */
export interface TurnStore {
  save(turnId: string, state: RunState): Promise<void>
  load(turnId: string): Promise<RunState | undefined>
  remove(turnId: string): Promise<void>
}

export interface Payments {
  /** Lưu `key` cùng giao dịch, với ràng buộc UNIQUE. Gặp key đã có thì trả kết quả cũ, không hoàn tiền lần nữa. */
  refund(code: string, tenantId: string, key: string): Promise<string>
  /** Kết quả của giao dịch có `key` này, nếu nó đã xảy ra. */
  find(tenantId: string, key: string): Promise<string | undefined>
}

export function createRefundDesk(provider: ProviderAdapter, model: string, store: TurnStore, payments: Payments) {
  const refund: Tool<Turn> = {
    name: 'orders_refund',
    description: 'Hoàn tiền một đơn hàng theo mã',
    effect: 'write',
    inputSchema: { type: 'object', properties: { code: { type: 'string', pattern: '^DH\\d+$' } }, required: ['code'], additionalProperties: false },
    execute: ({ code }, { tenantId }, _signal, { operationKey }) => payments.refund(String(code), tenantId, operationKey),
  }
  const ai = createGateway<Turn>({
    model,
    provider,
    tools: [refund],
    authorize: () => 'allow', // Thay bằng kiểm tra quyền của bạn
    onCheckpoint: (state, { turnId }) => store.save(turnId, state),
  })

  async function finish({ turnId }: Turn, result: GatewayResult) {
    // Lưu result.messages vào hội thoại ở đây, rồi mới xóa lượt.
    await store.remove(turnId)
    return result.text
  }

  return {
    ask: async (turn: Turn, question: string) => finish(turn, await ai.run({ messages: [{ role: 'user', content: question }], context: turn })),

    /** Cho mỗi lượt còn trong bảng mà tiến trình chạy nó đã chết. Mỗi lượt chỉ một nơi được gọi. */
    async recover(turn: Turn) {
      const state = await store.load(turn.turnId)
      if (!state) return undefined
      const result = await ai.run({ state, decisions: [], context: turn })
      if (result.type === 'done') return finish(turn, result)
      const decisions = await Promise.all(
        result.pending.map(async ({ id: callId, operationKey }): Promise<Decision> => {
          const output = await payments.find(turn.tenantId, operationKey)
          // Chưa có giao dịch thì chạy lại. An toàn vì `refund` từ chối key trùng.
          return output === undefined ? { callId, type: 'approve' } : { callId, type: 'result', output }
        }),
      )
      return finish(turn, await ai.run({ state: result.state, decisions, context: turn }))
    },
  }
}
