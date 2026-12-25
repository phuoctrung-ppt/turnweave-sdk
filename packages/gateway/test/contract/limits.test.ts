import { describe, expect, it, vi } from 'vitest'
import { ConfigError, LimitError, createGateway, type GatewayOptions, type ReadTool } from '@turnweave/gateway'
import { ScriptedProvider, call, collect, end, failure, text, type Round } from './scripted.ts'

// Work that never ends must fail a test soon.
vi.setConfig({ testTimeout: 1_000 })

const never = () => new Promise<never>(() => {})

function setup(
  rounds: readonly Round[],
  options: Partial<GatewayOptions<undefined>> = {},
  execute: ReadTool<undefined>['execute'] = async () => 'fine',
) {
  const run = vi.fn(execute)
  const provider = new ScriptedProvider(rounds)
  const tool: ReadTool<undefined> = { name: 't', description: '', effect: 'read', inputSchema: { type: 'object' }, execute: run }
  const onToolError = vi.fn()
  const ai = createGateway({ model: 'm', provider, tools: [tool], onToolError, ...options })
  return {
    run,
    provider,
    onToolError,
    stream: (signal?: AbortSignal) => ai.stream('?', undefined, signal),
    told: () => provider.requests[1].messages.at(-1)!,
  }
}

describe('rounds and tool calls', () => {
  it('stops at maxRounds with an error that says so', async () => {
    const { stream, provider } = setup(
      [
        [...call('a', 't', '{}'), end],
        [...call('b', 't', '{}'), end],
      ],
      { limits: { maxRounds: 2 } },
    )
    const { error } = await failure(stream())
    expect(error).toBeInstanceOf(LimitError)
    expect(error).toMatchObject({ code: 'max_rounds' })
    expect(provider.requests).toHaveLength(2)
  })

  it('runs none of the calls of a reply that goes over maxToolCalls', async () => {
    const { stream, run } = setup(
      [
        [...call('a', 't', '{}'), end],
        [...call('b', 't', '{}'), ...call('c', 't', '{}'), end],
      ],
      { limits: { maxToolCalls: 2 } },
    )
    expect((await failure(stream())).error).toMatchObject({ code: 'max_tool_calls' })
    expect(run).toHaveBeenCalledTimes(1)
  })
})

describe('the length of a reply', () => {
  it('asks the provider to keep to maxOutputTokens, and sends no limit when there is none', async () => {
    const limited = setup([[end]], { limits: { maxOutputTokens: 100 } })
    await collect(limited.stream())
    expect(limited.provider.requests[0].maxOutputTokens).toBe(100)
    const free = setup([[end]])
    await collect(free.stream())
    expect(free.provider.requests[0]).not.toHaveProperty('maxOutputTokens')
  })

  it('says when the provider cut the reply', async () => {
    const { stream } = setup([[text('half an ans'), { type: 'end', truncated: true }]])
    expect((await failure(stream())).error).toMatchObject({ code: 'max_output_tokens' })
  })

  it.each([
    ['text', text('abcdefgh'.repeat(10))],
    ['arguments', call('a', 't', `"${'x'.repeat(80)}"`)[0]],
  ])('stops a provider that ignores the limit: %s', async (_name, event) => {
    const { stream, provider } = setup([[event, end]], { limits: { maxOutputTokens: 10 } })
    expect((await failure(stream())).error).toMatchObject({ code: 'max_output_tokens' })
    expect(provider.closed).toBe(1)
  })

  it('stops a model that repeats itself without end', async () => {
    let sent = 0
    const { stream } = setup([
      async function* () {
        while (sent < 5_000) {
          sent++
          yield text('the same again. ')
        }
      },
    ])
    expect((await failure(stream())).error).toMatchObject({ code: 'repetition' })
    expect(sent).toBeLessThan(500)
  })

  it('lets a long answer with a regular shape pass', async () => {
    const rows = Array.from({ length: 300 }, (_, index) => `| row ${index} | ok |\n`)
    const { stream } = setup([[...rows.map(text), end]])
    expect((await collect(stream())).at(-1)).toMatchObject({ type: 'done', text: rows.join('') })
  })
})

describe('the length of a tool result', () => {
  it('is cut at whole characters, and the model is told', async () => {
    const { stream, told } = setup([[...call('a', 't', '{}'), end], [end]], { limits: { maxToolOutputBytes: 8 } }, async () => 'đơn hàng đang xử lý')
    await collect(stream())
    expect(told().content).toMatch(/^đơn h\n\[.*7 of 26 bytes.*\]$/)
  })

  it('may fill the limit exactly', async () => {
    const { stream, told } = setup([[...call('a', 't', '{}'), end], [end]], { limits: { maxToolOutputBytes: 10 } }, async () => '0123456789')
    await collect(stream())
    expect(told().content).toBe('0123456789')
  })

  it('is measured after afterTool, which sees all of it', async () => {
    const afterTool = vi.fn(async () => 'short')
    const { stream, told } = setup([[...call('a', 't', '{}'), end], [end]], { afterTool, limits: { maxToolOutputBytes: 10 } }, async () =>
      'x'.repeat(50),
    )
    await collect(stream())
    expect(afterTool.mock.calls[0]).toEqual(expect.arrayContaining([{ content: 'x'.repeat(50) }]))
    expect(told().content).toBe('short')
  })
})

describe('toolTimeoutMs', () => {
  it.each<[string, ReadTool<undefined>['execute']]>([
    [
      'listens to its signal',
      (_input, _ctx, signal) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('stopped')))),
    ],
    ['ignores its signal', never],
  ])('tells the model about a tool that takes too long and %s', async (_name, execute) => {
    const { stream, told, run, onToolError } = setup(
      [
        [...call('a', 't', '{}'), end],
        [text('sorry'), end],
      ],
      { limits: { toolTimeoutMs: 10 } },
      execute,
    )
    const events = await collect(stream())
    expect(events).toContainEqual({ type: 'tool-result', id: 'a', name: 't', ok: false })
    expect(events.at(-1)).toMatchObject({ type: 'done', text: 'sorry' })
    expect(told()).toMatchObject({ toolSuccess: false, content: expect.stringMatching(/did not finish in time/) })
    expect(run.mock.calls[0][2].aborted).toBe(true)
    expect(onToolError.mock.calls[0][0]).toMatchObject({ name: 'TimeoutError' })
  })
})

describe('deadlineMs', () => {
  const slow: Array<[string, readonly Round[], Partial<GatewayOptions<undefined>>, ReadTool<undefined>['execute']?]> = [
    [
      'the provider',
      [
        async function* () {
          await never()
          yield end
        },
      ],
      {},
    ],
    ['a tool', [[...call('a', 't', '{}'), end]], {}, never],
    ['a hook', [[...call('a', 't', '{}'), end]], { authorize: never }],
    ['the instructions', [], { instructions: never }],
  ]
  it.each(slow)('ends the turn while it waits for %s', async (_name, rounds, options, execute) => {
    const { stream } = setup(rounds, { ...options, limits: { deadlineMs: 20 } }, execute)
    const { error } = await failure(stream())
    expect(error).toBeInstanceOf(LimitError)
    expect(error).toMatchObject({ code: 'deadline' })
  })

  it.each(slow)('leaves an abort of the host an abort, also while it waits for %s', async (_name, rounds, options, execute) => {
    const abort = new AbortController()
    const { stream } = setup(rounds, { ...options, limits: { deadlineMs: 5_000 } }, execute)
    setTimeout(() => abort.abort(), 10)
    expect((await failure(stream(abort.signal))).error.name).toBe('AbortError')
  })

  it('starts anew for every turn', async () => {
    const ai = createGateway({
      model: 'm',
      provider: {
        async *stream() {
          yield end
        },
      },
      limits: { deadlineMs: 40 },
    })
    for (let turn = 0; turn < 3; turn++) {
      await collect(ai.stream('?', undefined))
      await new Promise(resolve => setTimeout(resolve, 20))
    }
  })
})

it.each([
  { limits: { maxRounds: 0 } },
  { limits: { maxToolCalls: 1.5 } },
  { limits: { maxOutputTokens: -1 } },
  { limits: { maxToolOutputBytes: NaN } },
  { limits: { toolTimeoutMs: 2 ** 31 } },
  { limits: { deadlineMs: '5' as never } },
  { retry: { maxRetries: -1 } },
  { retry: { baseDelayMs: NaN } },
  { retry: { maxDelayMs: 2 ** 31 } },
])('refuses a setting that cannot work: %j', options => {
  expect(() => setup([], options)).toThrow(ConfigError)
})
