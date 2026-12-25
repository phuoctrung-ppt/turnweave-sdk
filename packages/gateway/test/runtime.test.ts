import { it, expect } from 'vitest'
import { RoundUsage, boundedProvider, createGateway, promptImage, runSubagent, streamContinuations } from '../src/index.ts'
it('merges repeated snapshots once after resuming', () => {
  const tracker = new RoundUsage({ inputTokens: 5, outputTokens: 2 })
  tracker.observe({ inputTokens: 7, outputTokens: 1 })
  tracker.observe({ outputTokens: 3 })
  tracker.nextRound()
  tracker.nextRound()
  expect(tracker.total).toEqual({ inputTokens: 12, outputTokens: 5 })
})
it('preserves encoded image bytes', async () => {
  const image = await promptImage(Uint8Array.of(1, 2, 3), { width: 1, height: 1, mediaType: 'image/png' })
  expect(image.data).toBe('AQID')
  expect(image.bytes).toBe(3)
})
it('isolates a subagent request from prior conversation', async () => {
  const gateway = createGateway({
    model: 'test',
    provider: {
      async *stream(request) {
        expect(request.messages).toEqual([{ role: 'user', content: 'inspect' }])
        yield { type: 'text-delta', text: 'ok' }
        yield { type: 'end' }
      },
    },
  })
  const result = await runSubagent(gateway, 'inspect', undefined, new AbortController().signal, () => {})
  expect(result.text).toBe('ok')
})
it('continues a rejected request without executing it', async () => {
  let calls = 0
  const gateway = createGateway({
    model: 'test',
    tools: [
      {
        name: 'save',
        effect: 'write',
        description: 'save',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        async execute() {
          calls++
          return 'saved'
        },
      },
    ],
    authorize: () => 'ask',
    provider: {
      async *stream(request) {
        if (request.messages.at(-1)?.role === 'user')
          yield { type: 'tool-call-delta', id: 'one', name: 'save', argumentsDelta: '{}' }
        else yield { type: 'text-delta', text: 'declined' }
        yield { type: 'end' }
      },
    },
  })
  const events = []
  for await (const event of streamContinuations(
    gateway,
    { messages: [{ role: 'user', content: 'save' }], context: undefined, signal: new AbortController().signal },
    ({ pending }) => [{ callId: pending[0].id, type: 'reject' }],
  ))
    events.push(event)
  expect(events.at(-1)).toMatchObject({ type: 'done', text: 'declined' })
  expect(calls).toBe(0)
})

it('times out an adapter even if it ignores cancellation', async () => {
  const provider = boundedProvider(
    {
      async *stream() {
        await new Promise<void>(() => {})
      },
    },
    {},
    10,
  )
  const stream = provider.stream({ model: 'test', tools: [], messages: [] }, new AbortController().signal)
  await expect(stream[Symbol.asyncIterator]().next()).rejects.toMatchObject({ name: 'TimeoutError' })
})

it('retains lower bounds across incomplete and complete rounds', async () => {
  const { addUsage } = await import('../src/index.ts')
  const first = addUsage({ inputTokens: 100, outputTokens: 50 }, { inputTokens: 25 })
  expect(addUsage(first, { inputTokens: 100, outputTokens: 50 })).toEqual({
    inputTokens: 225,
    minimumOutputTokens: 100,
  })
})
it('includes vision patches in context and respects provider totals', async () => {
  const agent = createGateway({
    model: 'test',
    provider: {
      async *stream() {
        yield { type: 'end' }
      },
    },
  })
  const image = await promptImage(Uint8Array.of(1), { mediaType: 'image/webp', width: 2048, height: 2048 })
  const input = { context: undefined, messages: [{ role: 'user' as const, content: 'hello', images: [image] }] }
  const usage = await agent.contextUsage(input)
  expect(usage.images).toBe(4096)
  const known = await agent.contextUsage({ ...input, totalTokens: 2000 })
  expect(known.total).toBe(2000)
  expect(known.conversation + known.images!).toBe(2000)
})
it('reports partial usage once on a failed subagent', async () => {
  const agent = createGateway({
    model: 'test',
    provider: {
      async *stream() {
        yield { type: 'usage', usage: { inputTokens: 23 } }
        throw Error('interrupted')
      },
    },
  })
  let count
  await expect(
    runSubagent(
      agent,
      'inspect',
      undefined,
      new AbortController().signal,
      () => {},
      100,
      (usage) => {
        count = usage.inputTokens
      },
    ),
  ).rejects.toThrow()
  expect(count).toBe(23)
})

it('does not blame the provider for a slow reader', async () => {
  const provider = boundedProvider(
    {
      async *stream() {
        for (const text of ['a', 'b']) yield { type: 'text-delta', text }
        yield { type: 'end' }
      },
    },
    {},
    1000,
    20,
  )
  let events = 0
  for await (const _ of provider.stream({ model: 'test', tools: [], messages: [] }, new AbortController().signal)) {
    events++
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  expect(events).toBe(3)
})
it('hands a suspension to the caller when nobody decides', async () => {
  const gateway = createGateway({
    model: 'test',
    tools: [{ name: 'save', effect: 'write', description: '', inputSchema: { type: 'object' }, execute: async () => '' }],
    authorize: () => 'ask',
    provider: {
      async *stream() {
        yield { type: 'tool-call-delta', id: 'one', name: 'save', argumentsDelta: '{}' }
        yield { type: 'end' }
      },
    },
  })
  const input = { messages: [{ role: 'user' as const, content: 'save' }], context: undefined, signal: new AbortController().signal }
  const events = []
  for await (const event of streamContinuations(gateway, input, () => [])) events.push(event.type)
  expect(events.at(-1)).toBe('suspended')
})
