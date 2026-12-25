import { ChatCompletionsAdapter, createGateway, type ModelMessage, type ReadTool } from '@turnweave/gateway'

export type Principal = { tenantId: string; userId: string }

/** Thay bằng service có sẵn của bạn. Service tự kiểm tra quyền trên từng bản ghi. */
export interface OrderService {
  status(code: string, actor: Principal, signal: AbortSignal): Promise<string>
}

/** Tạo một lần khi server khởi động, dùng chung cho mọi người dùng. */
export function createAssistant(orders: OrderService, config: { endpoint: string; apiKey?: string; model: string }) {
  const ordersFind: ReadTool<Principal> = {
    name: 'orders_find',
    description: 'Tra trạng thái đơn hàng theo mã khách cung cấp, ví dụ DH001',
    effect: 'read',
    inputSchema: {
      type: 'object',
      properties: { code: { type: 'string', pattern: '^DH\\d+$', description: 'Mã đơn hàng' } },
      required: ['code'],
      additionalProperties: false,
    },
    execute: (input, principal, signal) => orders.status(String(input.code), principal, signal),
  }

  return createGateway<Principal>({
    model: config.model,
    provider: new ChatCompletionsAdapter({
      endpoint: config.endpoint,
      ...(config.apiKey && { apiKey: config.apiKey }),
    }),
    instructions: 'Bạn là trợ lý bán hàng. Chỉ nói về đơn hàng khi đã tra bằng tool.',
    tools: [ordersFind],
    limits: { deadlineMs: 120_000 },
    onToolError: (error, call) => console.error(`Tool ${call.name} lỗi`, error),
  })
}

/** Giữ các lượt hỏi gần nhất. Cắt ngay trước câu hỏi để không tách tool call khỏi kết quả của nó. */
export function recentTurns(messages: readonly ModelMessage[], turns: number): ModelMessage[] {
  const questions = messages.flatMap((message, index) => (message.role === 'user' ? [index] : []))
  return messages.slice(questions.at(-turns) ?? 0)
}
