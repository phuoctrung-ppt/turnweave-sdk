import { createServer, type IncomingMessage } from 'node:http'
import type { ModelMessage } from '@turnweave/gateway'
import { createAssistant, recentTurns, type OrderService, type Principal } from './assistant.ts'

// ── Ba phần bạn thay bằng hệ thống của mình ──────────────────────────
const orders: OrderService = {
  async status(code, actor) {
    return actor.tenantId === 'store_a' && code === 'DH001' ? 'DH001: Đang xử lý' : 'Không tìm thấy đơn'
  },
}
/** Lấy danh tính từ phiên đăng nhập đã kiểm chứng, không lấy từ body. */
async function authenticate(req: IncomingMessage): Promise<Principal | undefined> {
  return req.headers.authorization === 'Bearer demo' ? { tenantId: 'store_a', userId: 'u_1' } : undefined
}
/** Bản demo giữ lịch sử trong RAM. Khi chạy thật, dùng database của bạn. */
const conversations = new Map<string, ModelMessage[]>()
// ─────────────────────────────────────────────────────────────────────

const assistant = createAssistant(orders, {
  endpoint: process.env.CHAT_COMPLETIONS_URL!,
  apiKey: process.env.MODEL_KEY,
  model: process.env.MODEL!,
})

async function readMessage(req: IncomingMessage): Promise<{ conversationId: string; message: string } | undefined> {
  let raw = ''
  for await (const chunk of req.setEncoding('utf8')) {
    raw += chunk
    if (raw.length > 32_000) return undefined
  }
  try {
    const { conversationId, message } = JSON.parse(raw)
    if (typeof conversationId === 'string' && typeof message === 'string' && message.trim()) return { conversationId, message }
  } catch {
    /* trả 400 ở dưới */
  }
}

export const server = createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/chat') return void res.writeHead(404).end()
  const principal = await authenticate(req)
  if (!principal) return void res.writeHead(401).end()
  const body = await readMessage(req)
  if (!body) return void res.writeHead(400).end()

  // Người dùng đóng tab thì dừng cả model lẫn tool.
  const abort = new AbortController()
  res.on('close', () => abort.abort())
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' })
  const send = (event: object) => res.write(`data: ${JSON.stringify(event)}\n\n`)

  // Khóa có tenant và user, nên biết ID hội thoại của người khác cũng không đọc được.
  const key = JSON.stringify([principal.tenantId, principal.userId, body.conversationId])
  const history = recentTurns(conversations.get(key) ?? [], 20)
  const messages: ModelMessage[] = [...history, { role: 'user', content: body.message }]
  try {
    for await (const event of assistant.stream({ messages, context: principal, signal: abort.signal })) {
      if (event.type === 'done') {
        // Chỉ lưu lượt đã hoàn tất. messages có kết quả tool, nên không gửi xuống trình duyệt.
        conversations.set(key, event.messages)
        send({ type: 'done' })
      } else send(event)
    }
  } catch (error) {
    if (!abort.signal.aborted) {
      console.error(error)
      send({ type: 'error', message: 'Trợ lý đang gặp sự cố, vui lòng thử lại.' })
    }
  }
  res.end()
})

server.listen(Number(process.env.PORT ?? 3000))
