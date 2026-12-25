import { describe, expect, it, vi } from 'vitest'
import { ConfigError, ToolConfigError, createGateway, type GatewayOptions, type ReadTool } from '@turnweave/gateway'
import { ScriptedProvider, call, collect, end } from './scripted.ts'

const shared: ReadTool<undefined> = {
  name: 'read_file',
  description: 'Read a file',
  effect: 'read',
  execute: async () => 'from disk',
  inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
}
const provider = () => new ScriptedProvider([[...call('a', 'read_file', '{"path":"x"}'), end], [end]])

function problem(options: Partial<GatewayOptions<undefined>>): ToolConfigError {
  try {
    createGateway({ model: 'm', provider: provider(), ...options })
  } catch (error) {
    return error as ToolConfigError
  }
  throw new Error('Expected createGateway to fail')
}

describe('overrides', () => {
  it('replaces how a tool runs and keeps the rest of it', async () => {
    const script = provider()
    const original = vi.fn(shared.execute)
    const ai = createGateway({
      model: 'm',
      provider: script,
      tools: [{ ...shared, execute: original }],
      overrides: { read_file: { execute: async ({ path }) => `s3:${path}` } },
    })
    await collect(ai.stream('?', undefined))
    expect(script.requests[0].tools).toEqual([{ name: 'read_file', description: 'Read a file', inputSchema: shared.inputSchema }])
    expect(script.requests[1].messages.at(-1)).toMatchObject({ content: 's3:x' })
    expect(original).not.toHaveBeenCalled()
  })

  it('replaces the description and the schema, by which calls are then checked', async () => {
    const script = provider()
    const execute = vi.fn(shared.execute)
    const inputSchema = { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false }
    await collect(
      createGateway({
        model: 'm',
        provider: script,
        tools: [{ ...shared, execute }],
        overrides: { read_file: { description: 'By key', inputSchema } },
      }).stream('?', undefined),
    )
    expect(script.requests[0].tools[0]).toMatchObject({ description: 'By key', inputSchema })
    expect(execute).not.toHaveBeenCalled()
  })

  it('leaves the shared tool as it was, also where a field is undefined', async () => {
    const before = structuredClone({ ...shared, execute: undefined })
    const script = provider()
    await collect(
      createGateway({ model: 'm', provider: script, tools: [shared], overrides: { read_file: { description: undefined } } }).stream('?', undefined),
    )
    expect(script.requests[0].tools[0].description).toBe('Read a file')
    expect({ ...shared, execute: undefined }).toEqual(before)
  })

  it('keeps `this` of a tool, and of an override', async () => {
    const own = {
      ...shared,
      root: 'disk',
      async execute(this: { root: string }) {
        return this.root
      },
    } as ReadTool<undefined>
    const patch = {
      root: 's3',
      async execute(this: { root: string }) {
        return this.root
      },
    } as Partial<ReadTool<undefined>>
    for (const [overrides, content] of [
      [undefined, 'disk'],
      [{ read_file: patch }, 's3'],
    ] as const) {
      const script = provider()
      await collect(createGateway({ model: 'm', provider: script, tools: [own], overrides }).stream('?', undefined))
      expect(script.requests[1].messages.at(-1)).toMatchObject({ content })
    }
  })
})

describe('a wrong tool configuration', () => {
  it.each<[string, Partial<GatewayOptions<undefined>>, ToolConfigError['code'], string]>([
    ['an override for a tool that is not there', { tools: [shared], overrides: { raed_file: {} } }, 'unknown_tool', 'raed_file'],
    ['two tools of one name', { tools: [shared, shared] }, 'duplicate_tool', 'read_file'],
    ['a schema with an unsupported keyword', { tools: [{ ...shared, inputSchema: { $ref: '#' } }] }, 'invalid_schema', 'read_file'],
    ['such a schema in an override', { tools: [shared], overrides: { read_file: { inputSchema: { $ref: '#' } } } }, 'invalid_schema', 'read_file'],
    ['a tool that writes, without authorize', { tools: [{ ...shared, effect: 'write' }] }, 'invalid_tool', 'read_file'],
    [
      'an override that makes a tool write, without authorize',
      { tools: [shared], overrides: { read_file: { effect: 'write' } } },
      'invalid_tool',
      'read_file',
    ],
    ['an effect that does not exist', { tools: [{ ...shared, effect: 'wirte' as 'write' }], authorize: () => 'allow' }, 'invalid_tool', 'read_file'],
    ['a tool without a function', { tools: [{ ...shared, execute: undefined as never }] }, 'invalid_tool', 'read_file'],
    ['a tool without a name', { tools: [{ ...shared, name: '' }] }, 'invalid_tool', ''],
  ])('is reported when the gateway is created: %s', (_name, options, code, tool) => {
    const error = problem(options)
    expect(error).toBeInstanceOf(ToolConfigError)
    expect(error).toBeInstanceOf(ConfigError)
    expect(error).toMatchObject({ code, tool })
    expect(error.message).toContain(tool)
  })
})
