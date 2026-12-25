import { createServer, type IncomingMessage } from 'node:http'
import type { ModelMessage } from '@turnweave/gateway'
import {
  createAssistant,
  recentTurns,
  type OrderService,
  type Principal,
} from './assistant.ts'

// ── Replace these three parts with your own systems ─────────────────
const orders: OrderService = {
  async status(code, actor) {
    return actor.tenantId === 'store_a' && code === 'ORD001'
      ? 'ORD001: Processing'
      : 'Order not found'
  },
}
/** Take the identity from a verified session, never from the request body. */
async function authenticate(
  req: IncomingMessage,
): Promise<Principal | undefined> {
  return req.headers.authorization === 'Bearer demo'
    ? { tenantId: 'store_a', userId: 'u_1' }
    : undefined
}
/** The demo keeps the history in memory. Use your database in production. */
const conversations = new Map<string, ModelMessage[]>()
// ─────────────────────────────────────────────────────────────────────

const assistant = createAssistant(orders, {
  endpoint: process.env.CHAT_COMPLETIONS_URL!,
  apiKey: process.env.MODEL_KEY,
  model: process.env.MODEL!,
})

async function readMessage(
  req: IncomingMessage,
): Promise<{ conversationId: string; message: string } | undefined> {
  let raw = ''
  for await (const chunk of req.setEncoding('utf8')) {
    raw += chunk
    if (raw.length > 32_000) return undefined
  }
  try {
    const { conversationId, message } = JSON.parse(raw)
    if (
      typeof conversationId === 'string' &&
      typeof message === 'string' &&
      message.trim()
    )
      return { conversationId, message }
  } catch {
    /* answered with 400 below */
  }
}

export const server = createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/chat')
    return void res.writeHead(404).end()
  const principal = await authenticate(req)
  if (!principal) return void res.writeHead(401).end()
  const body = await readMessage(req)
  if (!body) return void res.writeHead(400).end()

  // Stop the model and the tools when the user closes the tab.
  const abort = new AbortController()
  res.on('close', () => abort.abort())
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
  })
  const send = (event: object) =>
    res.write(`data: ${JSON.stringify(event)}\n\n`)

  // The key includes the tenant and user, so knowing the ID of another
  // conversation does not give access to it.
  const key = JSON.stringify([
    principal.tenantId,
    principal.userId,
    body.conversationId,
  ])
  // Allow one turn per conversation at a time, with a lock in your database.
  // Otherwise the turn that ends last overwrites the other.
  const history = recentTurns(conversations.get(key) ?? [], 20)
  const messages: ModelMessage[] = [
    ...history,
    { role: 'user', content: body.message },
  ]
  try {
    for await (const event of assistant.stream({
      messages,
      context: principal,
      signal: abort.signal,
    })) {
      if (event.type === 'done') {
        // Only save completed turns. messages contains tool results, so it is
        // not sent to the browser.
        conversations.set(key, event.messages)
        send({ type: 'done' })
      } else send(event)
    }
  } catch (error) {
    if (!abort.signal.aborted) {
      console.error(error)
      send({
        type: 'error',
        message: 'Something went wrong. Please try again.',
      })
    }
  }
  res.end()
})

server.listen(Number(process.env.PORT ?? 3000))
