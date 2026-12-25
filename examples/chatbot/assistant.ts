import {
  ChatCompletionsAdapter,
  createGateway,
  type ModelMessage,
  type ReadTool,
} from '@turnweave/gateway'

export type Principal = { tenantId: string; userId: string }

/**
 * Replace this with your existing service. It must check permissions on each
 * record.
 */
export interface OrderService {
  status(code: string, actor: Principal, signal: AbortSignal): Promise<string>
}

/** Create it once at startup and share it between all users. */
export function createAssistant(
  orders: OrderService,
  config: { endpoint: string; apiKey?: string; model: string },
) {
  const ordersFind: ReadTool<Principal> = {
    name: 'orders_find',
    description: 'Look up the status of an order by its number, such as ORD001',
    effect: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        code: {
          type: 'string',
          pattern: '^ORD\\d+$',
          description: 'Order number',
        },
      },
      required: ['code'],
      additionalProperties: false,
    },
    execute: (input, principal, signal) =>
      orders.status(String(input.code), principal, signal),
  }

  return createGateway<Principal>({
    model: config.model,
    provider: new ChatCompletionsAdapter({
      endpoint: config.endpoint,
      ...(config.apiKey && { apiKey: config.apiKey }),
    }),
    instructions:
      'You are a sales assistant. Look up an order before you discuss it.',
    tools: [ordersFind],
    limits: { deadlineMs: 120_000 },
    onToolError: (error, call) =>
      console.error(`Tool ${call.name} failed`, error),
  })
}

/**
 * Keeps the most recent turns. Cuts right before a question, so that no tool
 * call is separated from its result.
 */
export function recentTurns(
  messages: readonly ModelMessage[],
  turns: number,
): ModelMessage[] {
  const questions = messages.flatMap((message, index) =>
    message.role === 'user' ? [index] : [],
  )
  return messages.slice(questions.at(-turns) ?? 0)
}
