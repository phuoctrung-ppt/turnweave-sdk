import { describe, expect, it } from 'vitest'
import { Agent } from './core.js'
import { CONTROL_OUTPUT_TOKENS, EXECUTION_OUTPUT_TOKENS, OutputGuard, repetitionStart } from './output-guard.js'
import type { ModelEvent, ModelRequest, ProviderAdapter } from '../contracts/model.js'
import type { AgentEvent } from './events.js'
import { lifecycleControlEvents } from '../test-utils/lifecycle.test-support.js'

const prose = Array.from({ length: 400 }, (_, i) => `Line ${i}: the value of item ${i * 7} is ${i * i}.`).join('\n')

describe('repetitionStart', () => {
  it('finds a degenerate loop and keeps one copy of the repeated unit', () => {
    const text = 'Plan ready.\n' + '</system>\n'.repeat(1000)
    const kept = text.slice(0, repetitionStart(text))
    expect(kept.startsWith('Plan ready.\n</system>')).toBe(true)
    expect(kept.length).toBeLessThan(30)
  })

  it('ignores ordinary long text', () => {
    expect(repetitionStart(prose)).toBeUndefined()
  })
})

describe('OutputGuard', () => {
  it('cuts text past the output cap', () => {
    const guard = new OutputGuard(100)
    expect(guard.text(prose.slice(0, 300))).toBeUndefined()
    expect(guard.text(prose.slice(0, 2000))).toBe('length')
  })

  it('counts tool-call argument text against the cap', () => {
    const guard = new OutputGuard(100)
    expect(guard.args(300)).toBeUndefined()
    expect(guard.args(1000)).toBe('length')
  })
})

/** Streams `head` and then repeats `unit` until the runtime stops reading. */
class LoopingProvider implements ProviderAdapter {
  readonly requests: ModelRequest[] = []
  yielded = 0

  constructor(private readonly script: (request: ModelRequest, index: number) => { head: string; unit?: string } | ModelEvent[] | undefined) {}

  async *stream(request: ModelRequest): AsyncIterable<ModelEvent> {
    this.requests.push(structuredClone(request))
    const step = this.script(request, this.requests.length - 1)
    if (step === undefined) { yield* lifecycleControlEvents(request) ?? [{ type: 'text-delta', text: 'done' }, { type: 'end' }]; return }
    if (Array.isArray(step)) { yield* step; return }
    yield { type: 'text-delta', text: step.head }
    // A safety stop so a broken guard fails the test instead of hanging it.
    for (let i = 0; step.unit && i < 200_000; i++) { this.yielded++; yield { type: 'text-delta', text: step.unit } }
    yield { type: 'end' }
  }
}

const phase = (request: ModelRequest) =>
  /^\[Loop phase: (\w+)\]/.exec([...request.messages].reverse().find(m => m.role === 'user' && m.content.startsWith('[Loop phase:'))?.content ?? '')?.[1]

describe('Agent output limits', () => {
  it('caps control phases tighter than execution', async () => {
    const provider = new LoopingProvider(request => phase(request) === 'execution' ? [{ type: 'text-delta', text: 'Hello' }, { type: 'end' }] : undefined)
    await new Agent(provider, { model: 'fake' }).chat('summarize')
    const caps = provider.requests.map(request => [phase(request), request.maxOutputTokens])
    expect(caps).toContainEqual(['preparation', CONTROL_OUTPUT_TOKENS])
    expect(caps).toContainEqual(['execution', EXECUTION_OUTPUT_TOKENS])
  })

  it('cuts a degenerate execution reply, keeps it out of history and asks again', async () => {
    const events: AgentEvent[] = []
    let executions = 0
    const provider = new LoopingProvider(request => {
      if (phase(request) !== 'execution') return undefined
      return executions++ === 0 ? { head: 'Result:\n', unit: '</system>\n' } : [{ type: 'text-delta', text: 'Final answer' }, { type: 'end' }]
    })
    const result = await new Agent(provider, { model: 'fake', onEvent: event => events.push(event) }).chat('summarize')

    expect(result.content).toBe('Final answer')
    expect(provider.yielded).toBeLessThan(2000)
    const retry = provider.requests.filter(request => phase(request) === 'execution')[1]
    expect(JSON.stringify(retry.messages).split('</system>').length).toBeLessThan(5)
    expect(events.some(event => event.type === 'progress' && /repeat/i.test(event.message))).toBe(true)
  })

  it('asks again with the reason when the provider stopped an empty reply at the output cap', async () => {
    let executions = 0
    const provider = new LoopingProvider(request => {
      if (phase(request) !== 'execution') return undefined
      return executions++ === 0 ? [{ type: 'end', truncated: true }] : [{ type: 'text-delta', text: 'Final answer' }, { type: 'end' }]
    })
    const result = await new Agent(provider, { model: 'fake' }).chat('summarize')

    expect(result.content).toBe('Final answer')
    const retry = provider.requests.filter(request => phase(request) === 'execution')[1]
    expect(JSON.stringify(retry.messages)).toContain('without any answer or tool call')
  })

  it('does not run a tool call whose arguments the output cap cut off, and says why', async () => {
    let executions = 0
    const provider = new LoopingProvider(request => {
      if (phase(request) !== 'execution') return undefined
      return executions++ === 0
        ? [{ type: 'tool-call-delta', id: 'call-1', name: 'write_file', argumentsDelta: '{"path":"a.md","content":"lo' }, { type: 'end', truncated: true }]
        : [{ type: 'text-delta', text: 'Final answer' }, { type: 'end' }]
    })
    const result = await new Agent(provider, { model: 'fake' }).chat('summarize')

    expect(result.content).toBe('Final answer')
    const retry = provider.requests.filter(request => phase(request) === 'execution')[1]
    expect(JSON.stringify(retry.messages)).toContain('before the arguments for write_file were complete')
  })

  it('cuts a degenerate control reply and still reads the JSON before it', async () => {
    const provider = new LoopingProvider(request => {
      if (phase(request) !== 'preparation') return undefined
      const [contract] = lifecycleControlEvents(request)! as Array<{ type: 'text-delta'; text: string }>
      return { head: contract.text + '\n', unit: '</system>\n' }
    })
    const result = await new Agent(provider, { model: 'fake' }).chat('summarize')

    expect(result.content).toBe('done')
    expect(provider.yielded).toBeLessThan(2000)
    expect(provider.requests.filter(request => phase(request) === 'preparation')).toHaveLength(1)
  })
})
