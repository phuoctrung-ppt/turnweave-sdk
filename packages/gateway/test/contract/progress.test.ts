import { describe, expect, it } from 'vitest'
import { createGateway, type GatewayOptions, type ModelMessage, type Tool } from '@turnweave/gateway'
import { ScriptedProvider, call, end, text, type Round } from './scripted.ts'

const question: ModelMessage[] = [{ role: 'user', content: 'Where?' }]
const tool = (name: string, execute: Tool<undefined>['execute'] = async () => `${name} ok`, effect: 'read' | 'write' = 'read'): Tool<undefined> => ({
  name,
  description: '',
  effect,
  inputSchema: { type: 'object' },
  execute,
})

/** A host that keeps the last conversation. */
function host(rounds: Round[], options: Partial<GatewayOptions<undefined>> = {}) {
  const seen: ModelMessage[][] = []
  const provider = new ScriptedProvider(rounds)
  const ai = createGateway({
    model: 'm',
    provider,
    retry: false,
    tools: [tool('find'), tool('read')],
    onProgress: messages => void seen.push(messages),
    ...options,
  })
  return { ai, provider, seen }
}
/** The model cannot be reached. */
const down: Round = () => {
  throw new Error('down')
}
const roles = (messages: readonly ModelMessage[] = []) => messages.map(({ role }) => role)

describe('onProgress', () => {
  it('keeps what tools have read when the model then fails, and the next turn can use it', async () => {
    const { ai, seen } = host([[...call('a', 'find', '{}'), end], down])
    await expect(ai.run({ messages: question, context: undefined })).rejects.toThrow('down')
    expect(seen).toHaveLength(1)
    expect(roles(seen[0])).toEqual(['user', 'assistant', 'tool'])
    const next = host([[text('Here'), end]])
    const done = await next.ai.run({ messages: [...seen[0], { role: 'user', content: 'Go on' }], context: undefined })
    expect(done).toMatchObject({ type: 'done', text: 'Here' })
    expect(JSON.stringify(next.provider.requests[0].messages)).toContain('find ok')
  })

  it('is whole in the middle of a batch, and says that the rest did not run', async () => {
    const stop = new AbortController()
    const { ai, seen } = host([[...call('a', 'find', '{}'), ...call('b', 'read', '{}'), end]], {
      tools: [
        tool('find'),
        tool('read', async () => {
          stop.abort()
          return 'too late'
        }),
      ],
    })
    await expect(ai.run({ messages: question, context: undefined, signal: stop.signal })).rejects.toThrow()
    const last = seen.at(-1)!
    expect(roles(last)).toEqual(['user', 'assistant', 'tool', 'tool'])
    expect(last[2]).toMatchObject({ toolCallId: 'a', content: 'find ok' })
    expect(last[3]).toMatchObject({ toolCallId: 'b', toolSuccess: false })
    expect(JSON.stringify(last)).not.toContain('too late')
  })

  it('is whole when an earlier call waits for the user and a later one is refused', async () => {
    const { ai, seen } = host(
      [
        [...call('a', 'pay', '{}'), ...call('b', 'gone', '{}'), end],
        [text('Later'), end],
      ],
      {
        tools: [tool('pay', undefined, 'write')],
        authorize: () => 'ask',
      },
    )
    expect(await ai.run({ messages: question, context: undefined })).toMatchObject({ type: 'suspended' })
    expect(
      seen
        .at(-1)!
        .flatMap(message => (message.role === 'tool' ? [message.toolCallId] : []))
        .sort(),
    ).toEqual(['a', 'b'])
    const next = await ai.run({ messages: [...seen.at(-1)!, { role: 'user', content: 'Leave it' }], context: undefined })
    expect(next).toMatchObject({ type: 'done', text: 'Later' })
  })

  it.each([true, false])('does not claim that a write which broke off never ran, with onCheckpoint: %s', async checkpoint => {
    const stop = new AbortController()
    const { ai, seen } = host([[...call('a', 'pay', '{}'), ...call('b', 'find', '{}'), end]], {
      tools: [
        tool('find'),
        tool(
          'pay',
          async () => {
            stop.abort()
            return 'paid'
          },
          'write',
        ),
      ],
      authorize: () => 'allow',
      ...(checkpoint && { onCheckpoint: async () => {} }),
    })
    await expect(ai.run({ messages: question, context: undefined, signal: stop.signal })).rejects.toThrow()
    const [paid, found] = seen.at(-1)!.slice(-2)
    expect(paid.content).toContain('not known whether pay took effect')
    expect(found.content).toContain('not executed')
  })

  it('hands out copies', async () => {
    const { ai } = host(
      [
        [...call('a', 'find', '{}'), end],
        [text('Done'), end],
      ],
      {
        onProgress: messages => void (messages.length = 0),
      },
    )
    const done = await ai.run({ messages: question, context: undefined })
    expect(roles(done.messages)).toEqual(['user', 'assistant', 'tool', 'assistant'])
  })

  it('holds what the user added, in a form that a question can follow', async () => {
    const queue = [[{ content: 'Also here' }]]
    const { ai, seen } = host([[...call('a', 'find', '{}'), end], down])
    await expect(ai.run({ messages: question, context: undefined, takeMessages: () => queue.shift() ?? [] })).rejects.toThrow('down')
    expect(roles(seen.at(-1))).toEqual(['user', 'assistant', 'tool', 'user', 'assistant'])
    expect(seen.at(-1)![3].content).toBe('Also here')
  })

  it('does not add checkpoints for tools that read, and comes after the one of a tool that writes', async () => {
    const log: string[] = []
    const { ai } = host(
      [
        [...call('a', 'find', '{}'), end],
        [...call('b', 'pay', '{}'), end],
        [text('Done'), end],
      ],
      {
        tools: [tool('find'), tool('pay', undefined, 'write')],
        authorize: () => 'allow',
        onCheckpoint: async () => void log.push('checkpoint'),
        onProgress: () => void log.push('progress'),
      },
    )
    await ai.run({ messages: question, context: undefined })
    expect(log).toEqual(['progress', 'checkpoint', 'checkpoint', 'progress', 'checkpoint', 'progress'])
  })

  it('ends the turn when it throws', async () => {
    const { ai, provider } = host([[...call('a', 'find', '{}'), end], [end]], {
      onProgress() {
        throw new Error('disk full')
      },
    })
    await expect(ai.run({ messages: question, context: undefined })).rejects.toThrow('disk full')
    expect(provider.requests).toHaveLength(1)
  })
})
