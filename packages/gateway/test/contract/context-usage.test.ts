import { expect, it } from 'vitest'
import { ConfigError, createGateway, type ModelMessage, type ReadTool } from '@turnweave/gateway'
import { ScriptedProvider } from './scripted.ts'

const tool = (name: string, description: string): ReadTool<string> => ({
  name,
  description,
  effect: 'read',
  inputSchema: { type: 'object' },
  execute: async () => '',
})
const messages: ModelMessage[] = [
  { role: 'user', content: 'u'.repeat(300) },
  { role: 'assistant', content: '', toolCalls: [{ id: 'a', name: 'big', arguments: { text: 'x'.repeat(600) } }] },
  { role: 'tool', toolCallId: 'a', toolName: 'big', content: 'r'.repeat(3_000) },
  { role: 'assistant', content: 'a'.repeat(300) },
]
const provider = new ScriptedProvider([])
const ai = createGateway<string>({
  model: 'm',
  provider,
  instructions: async name => name.repeat(90),
  tools: [tool('small', ''), tool('big', '')],
  overrides: { big: { description: 'd'.repeat(900) } },
})

it('tells what fills the request, with the real instructions and tools, and asks no model', async () => {
  const usage = await ai.contextUsage({ messages, context: 'you' })
  expect(usage).toMatchObject({ instructions: 90, conversation: 200, toolResults: 1_000 })
  expect(usage.toolCalls).toBeGreaterThan(200)
  expect(usage.tools.map(({ name }) => name)).toEqual(['small', 'big'])
  expect(usage.tools[1].tokens).toBeGreaterThan(300)
  expect(usage.bytesPerToken).toBeCloseTo(3, 1)
  expect((await ai.contextUsage({ messages, context: 'you', totalTokens: Math.round(usage.total / 2) })).bytesPerToken).toBeCloseTo(6, 1)
  expect(provider.requests).toEqual([])
})

it('shares out the total that the provider reported, without losing a token to rounding', async () => {
  for (const totalTokens of [undefined, 0, 1, 7, 1_003]) {
    const { total, instructions, toolDefinitions, conversation, toolCalls, toolResults, tools } = await ai.contextUsage({
      messages,
      context: 'you',
      totalTokens,
    })
    if (totalTokens !== undefined) expect(total).toBe(totalTokens)
    expect(instructions + toolDefinitions + conversation + toolCalls + toolResults).toBe(total)
    expect(tools.reduce((sum, { tokens }) => sum + tokens, 0)).toBe(toolDefinitions)
  }
  await expect(ai.contextUsage({ messages, context: 'you', totalTokens: -1 })).rejects.toThrow(ConfigError)
})

it('works before the first question and with nothing at all', async () => {
  expect(await ai.contextUsage({ messages: [], context: 'you' })).toMatchObject({ conversation: 0, instructions: 90 })
  const empty = createGateway({ model: 'm', provider })
  expect(await empty.contextUsage({ messages: [], context: undefined })).toEqual({
    total: 0,
    instructions: 0,
    toolDefinitions: 0,
    conversation: 0,
    toolCalls: 0,
    toolResults: 0,
    tools: [],
    bytesPerToken: 3,
  })
})
