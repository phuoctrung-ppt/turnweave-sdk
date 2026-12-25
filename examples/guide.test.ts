// The guide shows these files. This runs them against a stand-in for the model, and compares the guide with them.

import { readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { ModelMessage } from '@turnweave/gateway'
import { recentTurns } from './chatbot/assistant.ts'
import { chat } from './chatbot/client.ts'

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')

describe('the guide', () => {
  const entities: Record<string, string> = { '&lt;': '<', '&gt;': '>', '&quot;': '"', '&amp;': '&' }
  const blocks = [...read('../docs/sdk-guide.html').matchAll(/<pre[^>]*><code>([\s\S]*?)<\/code><\/pre>/g)]
    .map(([, code]) => code.replace(/&(?:lt|gt|quot|amp);/g, entity => entities[entity]).trim())

  it.each(['chatbot/quickstart.mjs', 'chatbot/assistant.ts', 'chatbot/server.ts', 'chatbot/client.ts', 'coding/ask.mjs'])('shows %s as it is', file => {
    expect(blocks).toContain(read(`./${file}`).trim())
  })

  it('shows the same prompt as agent-prompt.md', () => {
    const [, prompt] = /````text\n([\s\S]*?)\n````/.exec(read('../docs/agent-prompt.md'))!
    expect(blocks).toContain(prompt.trim())
  })

  it('and the prompt name the version of the package', () => {
    const { version } = JSON.parse(read('../packages/gateway/package.json'))
    expect(read('../docs/sdk-guide.html')).toContain(`turnweave-gateway-${version}.tgz`)
    expect(read('../docs/agent-prompt.md')).toContain(`@turnweave/gateway ${version}`)
    expect(read('../docs/sdk-guide.html')).toContain(`turnweave-coding-${JSON.parse(read('../packages/coding/package.json')).version}.tgz`)
  })
})

describe('the chatbot of the guide', () => {
  type Request = { messages: Array<{ role: string; content: string }> }
  const requests: Request[] = []
  let model: Server, app: Server, url: string

  beforeAll(async () => {
    model = createServer(async (req, res) => {
      let raw = ''
      for await (const chunk of req.setEncoding('utf8')) raw += chunk
      const request: Request = JSON.parse(raw)
      requests.push(request)
      const send = (delta: object, finish_reason: string | null) => res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`)
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const last = request.messages.at(-1)!
      const code = last.role === 'user' && /DH\d+/.exec(last.content)?.[0]
      if (code) send({ tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'orders_find', arguments: JSON.stringify({ code }) } }] }, 'tool_calls')
      else send({ content: `Trả lời: ${last.content}` }, 'stop')
      res.end('data: [DONE]\n\n')
    }).listen(0, '127.0.0.1')
    await new Promise(resolve => model.once('listening', resolve))
    vi.stubEnv('CHAT_COMPLETIONS_URL', `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1/chat/completions`)
    vi.stubEnv('MODEL', 'stand-in')
    vi.stubEnv('PORT', '0')
    app = (await import('./chatbot/server.ts')).server
    if (!app.listening) await new Promise(resolve => app.once('listening', resolve))
    url = `http://127.0.0.1:${(app.address() as AddressInfo).port}/chat`
  })
  afterAll(() => { app.close(); model.close(); vi.unstubAllEnvs() })

  it('looks an order up, streams the answer and remembers the conversation', async () => {
    const events: Array<Parameters<Parameters<typeof chat>[3]>[0]> = []
    await chat(url, 'demo', { conversationId: 'x', message: 'Đơn DH001?' }, event => events.push(event))
    expect(events).toEqual([
      { type: 'tool-call', id: 'c1', name: 'orders_find' },
      { type: 'tool-result', id: 'c1', name: 'orders_find', ok: true },
      { type: 'text-delta', text: 'Trả lời: DH001: Đang xử lý', round: 2 },
      // Without messages, which hold the results of tools.
      { type: 'done' },
    ])
    await chat(url, 'demo', { conversationId: 'x', message: 'cảm ơn' }, () => {})
    expect(requests.at(-1)!.messages.map(({ role }) => role)).toEqual(['system', 'user', 'assistant', 'tool', 'assistant', 'user'])
  })

  it('turns away who is not signed in', async () => {
    await expect(chat(url, 'wrong', { conversationId: 'x', message: 'hi' }, () => {})).rejects.toThrow('401')
  })

  it('shortens a history only between turns', () => {
    const turn = (n: number): ModelMessage[] => [
      { role: 'user', content: `${n}` },
      { role: 'assistant', content: '', toolCalls: [{ id: `${n}`, name: 't', arguments: {} }] },
      { role: 'tool', toolCallId: `${n}`, toolName: 't', content: '' },
      { role: 'assistant', content: 'ok' },
    ]
    const all = [1, 2, 3].flatMap(turn)
    expect(recentTurns(all, 2)).toEqual([2, 3].flatMap(turn))
    expect(recentTurns(all, 9)).toEqual(all)
    expect(recentTurns([], 2)).toEqual([])
  })
})
