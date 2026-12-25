import { lifecycleControlEvents } from '../test-utils/lifecycle.test-support.js'
import { createServer, type ServerResponse } from 'node:http'

/** Loopback-only Ollama fixture. No model weights, daemon or external requests. */
export async function startMockOllama() {
  const requests: Array<{ method?: string; path?: string; body?: Record<string, unknown> }> = []
  const json = (response: ServerResponse, status: number, value: unknown) => {
    response.writeHead(status, { 'content-type': 'application/json' })
    response.end(JSON.stringify(value))
  }
  const server = createServer((request, response) => {
    void (async () => {
      if (request.method === 'GET' && request.url === '/api/tags') {
        requests.push({ method: request.method, path: request.url })
        json(response, 200, { models: ['fake', 'second'].map(name => ({ name, model: name, digest: 'sha256:fixture', size: 0, modified_at: '2026-01-01T00:00:00Z' })) })
        return
      }
      if (request.method === 'POST' && request.url === '/api/chat') {
        let raw = ''
        for await (const chunk of request) raw += chunk
        const body = JSON.parse(raw) as Record<string, unknown>
        requests.push({ method: request.method, path: request.url, body })
        if (!['fake', 'second'].includes(String(body.model))) { json(response, 404, { error: 'model not found' }); return }
        const base = { model: body.model, created_at: '2026-01-01T00:00:00Z' }
        const control = lifecycleControlEvents({ ...body, messages: body.messages, tools: [] } as unknown as import('../contracts/model.js').ModelRequest)
        const message = { role: 'assistant', content: control?.find(e => e.type === 'text-delta')?.text ?? 'Mock Ollama response' }
        if (body.stream === false) { json(response, 200, { ...base, message, done: true }); return }
        response.writeHead(200, { 'content-type': 'application/x-ndjson' })
        response.write(`${JSON.stringify({ ...base, message, done: false })}\n`)
        response.end(`${JSON.stringify({ ...base, message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 3, eval_count: 2 })}\n`)
        return
      }
      json(response, 404, { error: 'unsupported mock endpoint' })
    })().catch(() => json(response, 400, { error: 'invalid mock request' }))
  })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const address = server.address() as { port: number }
  return {
    endpoint: `http://127.0.0.1:${address.port}`, requests,
    close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()) }),
  }
}
