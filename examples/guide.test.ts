// The guide shows these files. This runs them against a stand-in for the model, and compares the guide with them.

import { readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { ModelMessage, ProviderAdapter } from '@turnweave/gateway'
import { recentTurns } from './chatbot/assistant.ts'
import { createOrderDesk, type ChatStore } from './chatbot/approval.ts'
import { createRefundDesk, type Payments, type TurnStore } from './chatbot/checkpoint.ts'
import { chat } from './chatbot/client.ts'
import { buildGuide } from '../scripts/build-guide.mjs'

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')

describe('the guide', () => {
  const guide = read('../docs/sdk-guide.html')
  const entities: Record<string, string> = { '&lt;': '<', '&gt;': '>', '&quot;': '"', '&amp;': '&' }
  const blocks = [...guide.matchAll(/<pre[^>]*><code>([\s\S]*?)<\/code><\/pre>/g)].map(([, code]) =>
    code
      .replace(/<\/?span[^>]*>/g, '')
      .replace(/&(?:lt|gt|quot|amp);/g, entity => entities[entity])
      .trim(),
  )

  it('is up to date. If not, run `npm run docs`', () => {
    expect(guide === buildGuide()).toBe(true)
  })

  it('has a prompt for agents on every page, and no broken links', () => {
    for (const page of guide.split('<article ').slice(1)) expect(page).toMatch(/<figcaption><span>.*?(Agent|Full agent) prompt</)
    const ids = [...guide.matchAll(/\bid="([^"]+)"/g)].map(([, id]) => id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const [, target] of guide.matchAll(/href="#([^"]+)"/g)) expect(ids).toContain(target)
  })

  // A class of the page once moved all numbers out of the code.
  it('colors code with classes that nothing else uses', () => {
    const [, style] = /<style>([\s\S]*?)<\/style>/.exec(guide)!
    const page = guide.replace(/<pre[^>]*>[\s\S]*?<\/pre>/g, '')
    for (const name of ['string', 'keyword', 'number', 'comment']) {
      expect(page).not.toMatch(new RegExp(`class="[^"]*\\b${name}\\b`))
      expect(style.match(new RegExp(`\\.${name}\\b`, 'g'))).toHaveLength(1)
    }
  })

  it.each([
    'chatbot/quickstart.mjs',
    'chatbot/assistant.ts',
    'chatbot/server.ts',
    'chatbot/client.ts',
    'chatbot/approval.ts',
    'chatbot/checkpoint.ts',
    'coding/ask.mjs',
  ])('shows %s as it is', file => {
    expect(blocks).toContain(read(`./${file}`).trim())
  })

  it('shows the same prompt as agent-prompt.md', () => {
    const [, prompt] = /````text\n([\s\S]*?)\n````/.exec(read('../docs/agent-prompt.md'))!
    expect(blocks).toContain(prompt.trim())
  })

  it('and the prompt name the version of the package', () => {
    const { version } = JSON.parse(read('../packages/gateway/package.json'))
    expect(guide).toContain(`>v${version}<`)
    expect(read('../docs/agent-prompt.md')).toContain(`@turnweave/gateway ${version}`)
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
      const send = (delta: object, finish_reason: string | null) =>
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`)
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const last = request.messages.at(-1)!
      const code = last.role === 'user' && /ORD\d+/.exec(last.content)?.[0]
      if (code)
        send(
          { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'orders_find', arguments: JSON.stringify({ code }) } }] },
          'tool_calls',
        )
      else send({ content: `Answer: ${last.content}` }, 'stop')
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
  afterAll(() => {
    app.close()
    model.close()
    vi.unstubAllEnvs()
  })

  it('looks an order up, streams the answer and remembers the conversation', async () => {
    const events: Array<Parameters<Parameters<typeof chat>[3]>[0]> = []
    await chat(url, 'demo', { conversationId: 'x', message: 'Order ORD001?' }, event => events.push(event))
    expect(events).toEqual([
      { type: 'tool-call', id: 'c1', name: 'orders_find' },
      { type: 'tool-result', id: 'c1', name: 'orders_find', ok: true },
      { type: 'text-delta', text: 'Answer: ORD001: Processing', round: 2 },
      // Without messages, which hold the results of tools.
      { type: 'done' },
    ])
    await chat(url, 'demo', { conversationId: 'x', message: 'thanks' }, () => {})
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

describe('the approval of the guide', () => {
  const user = { tenantId: 'A', userId: '1' }
  function desk() {
    const chats = new Map<string, string>()
    const read = (chat: string) => JSON.parse(chats.get(chat) ?? '{"messages":[]}')
    const store: ChatStore = {
      load: async chat => read(chat).messages,
      save: async (chat, messages, waiting) => {
        chats.set(chat, JSON.stringify({ messages, waiting }))
      },
      async takeWaiting(chat, runId) {
        const { messages, waiting } = read(chat)
        if (waiting?.runId !== runId) return undefined
        chats.set(chat, JSON.stringify({ messages }))
        return waiting
      },
    }
    let calls = 0
    const provider: ProviderAdapter = {
      async *stream({ messages }) {
        const { role, content } = messages.at(-1)!
        const code = role === 'user' && /ORD\d+/.exec(content)?.[0]
        if (code) yield { type: 'tool-call-delta', id: `c${++calls}`, name: 'orders_cancel', argumentsDelta: JSON.stringify({ code }) }
        else yield { type: 'text-delta', text: content }
        yield { type: 'end' }
      },
    }
    const cancel = vi.fn(async (code: string) => `Canceled ${code}`)
    return { cancel, ...createOrderDesk(provider, 'm', store, cancel) }
  }

  it('cancels once, however often the button is pressed, and only for the user who was asked', async () => {
    const { ask, decide, cancel } = desk()
    const { runId, pending } = await ask(user, 'x', 'Cancel ORD001')
    expect(pending).toMatchObject([{ name: 'orders_cancel', arguments: { code: 'ORD001' } }])
    expect(await decide({ ...user, tenantId: 'B' }, 'x', runId!, { c1: true })).toBeUndefined()
    const answers = await Promise.all([1, 2].map(() => decide(user, 'x', runId!, { c1: true })))
    expect(answers).toEqual([{ text: 'Canceled ORD001' }, undefined])
    expect(cancel).toHaveBeenCalledExactlyOnceWith('ORD001', user)
  })

  it('goes on without it when the user refuses or asks something else', async () => {
    const { ask, decide, cancel } = desk()
    const first = await ask(user, 'x', 'Cancel ORD001')
    expect(await ask(user, 'x', 'Never mind, goodbye')).toEqual({ text: 'Never mind, goodbye' })
    expect(await decide(user, 'x', first.runId!, { c1: true })).toBeUndefined()
    const second = await ask(user, 'x', 'Cancel ORD002')
    expect((await decide(user, 'x', second.runId!, { c2: false }))?.text).toMatch(/refused/)
    expect(cancel).not.toHaveBeenCalled()
  })
})

describe('the recovery of the guide', () => {
  const turn = { turnId: 't1', tenantId: 'A' }
  const never = new Promise<never>(() => {})

  /** `crash`: when the process of the first request stops. The database outlives it. */
  async function crashed(crash: 'before the write' | 'after the write') {
    const turns = new Map<string, string>()
    const refunds = new Map<string, string>()
    const store: TurnStore = {
      save: async (id, state) => {
        turns.set(id, JSON.stringify(state))
      },
      load: async id => (turns.has(id) ? JSON.parse(turns.get(id)!) : undefined),
      remove: async id => {
        turns.delete(id)
      },
    }
    const payments: Payments = {
      async refund(code, tenant, key) {
        return refunds.get(tenant + key) ?? refunds.set(tenant + key, `Refunded ${code}`).get(tenant + key)!
      },
      find: async (tenant, key) => refunds.get(tenant + key),
    }
    const provider: ProviderAdapter = {
      async *stream({ messages }) {
        const { role, content } = messages.at(-1)!
        if (role === 'user') yield { type: 'tool-call-delta', id: 'c1', name: 'orders_refund', argumentsDelta: '{"code":"ORD001"}' }
        else yield { type: 'text-delta', text: content }
        yield { type: 'end' }
      },
    }
    const running = vi.fn(async (...given: Parameters<Payments['refund']>) => {
      if (crash === 'after the write') await payments.refund(...given)
      return never
    })
    void createRefundDesk(provider, 'm', store, { ...payments, refund: running }).ask(turn, 'Refund ORD001')
    await vi.waitFor(() => expect(running).toHaveBeenCalled())
    const refund = vi.spyOn(payments, 'refund')
    return { ...createRefundDesk(provider, 'm', store, payments), refund, refunds, turns }
  }

  it.each([
    ['before the write', 1],
    ['after the write', 0],
  ] as const)('refunds once when the server stopped %s', async (crash, again) => {
    const { recover, refund, refunds, turns } = await crashed(crash)
    expect(await recover(turn)).toBe('Refunded ORD001')
    expect(refund).toHaveBeenCalledTimes(again)
    expect(refunds.size).toBe(1)
    expect(turns.size).toBe(0)
    expect(await recover(turn)).toBeUndefined()
  })
})
