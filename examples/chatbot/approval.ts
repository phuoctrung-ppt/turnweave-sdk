import { createGateway, type GatewayResult, type ModelMessage, type ProviderAdapter, type RunState, type Tool } from '@turnweave/gateway'
import type { Principal } from './assistant.ts'

/** Thay bằng bảng trong database của bạn. Khóa `chat` phải gồm tenant và user. */
export interface ChatStore {
  load(chat: string): Promise<ModelMessage[]>
  /** Ghi đè cả hai, nên câu hỏi mới sẽ bỏ lượt đang chờ. */
  save(chat: string, messages: ModelMessage[], waiting?: RunState): Promise<void>
  /** Đọc và xóa trong một lệnh, như `UPDATE ... RETURNING`: bấm duyệt hai lần thì chỉ một request nhận được. */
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
    description: 'Hủy một đơn hàng theo mã. Người dùng sẽ được hỏi trước khi hủy, nên cứ gọi khi họ yêu cầu',
    effect: 'write',
    inputSchema: { type: 'object', properties: { code: { type: 'string', pattern: '^DH\\d+$' } }, required: ['code'], additionalProperties: false },
    execute: ({ code }, user) => cancel(String(code), user),
  }
  const ai = createGateway<Principal>({
    model,
    provider,
    instructions: 'Bạn là trợ lý bán hàng.',
    tools: [ordersCancel],
    authorize: (_call, tool) => (tool.effect === 'write' ? 'ask' : 'allow'),
  })
  const keyOf = (user: Principal, conversationId: string) => JSON.stringify([user.tenantId, user.userId, conversationId])

  /** Trả cho trình duyệt câu trả lời, hoặc những gì cần duyệt. `state` và `messages` ở lại server. */
  async function finish(chat: string, result: GatewayResult) {
    const waiting = result.type === 'suspended' ? result : undefined
    await store.save(chat, result.messages, waiting?.state)
    return { text: result.text, ...(waiting && { runId: waiting.state.runId, pending: waiting.pending }) }
  }

  return {
    async ask(user: Principal, conversationId: string, question: string) {
      const chat = keyOf(user, conversationId)
      const messages: ModelMessage[] = [...(await store.load(chat)), { role: 'user', content: question }]
      return finish(chat, await ai.run({ messages, context: user }))
    },

    /** Khi người dùng bấm nút. `approved` có đủ mã của các tool call trong `pending`. */
    async decide(user: Principal, conversationId: string, runId: string, approved: Record<string, boolean>) {
      const chat = keyOf(user, conversationId)
      const state = await store.takeWaiting(chat, runId)
      if (!state) return undefined // Đã duyệt rồi, hoặc cuộc trò chuyện đã đi tiếp
      const decisions = Object.entries(approved).map(([callId, yes]) => ({ callId, type: yes ? ('approve' as const) : ('reject' as const) }))
      return finish(chat, await ai.run({ state, decisions, context: user }))
    },
  }
}
