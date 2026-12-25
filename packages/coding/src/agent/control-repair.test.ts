import { describe, it, expect } from 'vitest'
import { Agent } from './core.js'
import { ProviderError, type ModelEvent, type ModelRequest, type ProviderAdapter } from '../contracts/model.js'

const preparation = { goal: 'Answer the actual user request', taskKind: 'analysis', criteria: [{ id: 'c1', text: 'Meet the requested outcome' }], steps: [{ id: 's1', text: 'Respond using available evidence' }], verificationStrategy: 'Check the answer' }

function makeProvider(handler: (stage: string, count: number, request: ModelRequest) => ModelEvent[]) {
  const requests: ModelRequest[] = []
  const counts: Record<string, number> = {}
  const provider: ProviderAdapter = { async *stream(request) {
    requests.push(structuredClone(request))
    const prompt = [...request.messages].reverse().find(m => m.role === 'user' && m.content.startsWith('[Loop phase:'))?.content ?? ''
    const stage = /^\[Loop phase: (\w+)\]/.exec(prompt)?.[1] ?? 'execution'
    const count = counts[stage] = (counts[stage] ?? 0) + 1
    const data = prompt ? JSON.parse(prompt.split('\n[Phase data]\n')[1]) : {}
    for (const event of handler(stage, count, request)) yield event
    void data
  } }
  return { provider, requests, counts }
}

describe('control reply repair', () => {
  it('retries an empty preparation reply once and succeeds', async () => {
    let prep = 0
    const { provider, counts } = makeProvider((stage, count) => {
      if (stage === 'preparation' && prep++ === 0) return [{ type: 'end' }]
      if (stage === 'preparation') return [{ type: 'text-delta', text: JSON.stringify(preparation) }, { type: 'end' }]
      if (stage === 'execution') return [{ type: 'text-delta', text: 'candidate' }, { type: 'end' }]
      if (stage === 'verify') return [{ type: 'text-delta', text: JSON.stringify({ passed: true, criterionIds: ['c1'], evidenceIds: [], issues: [] }) }, { type: 'end' }]
      return [{ type: 'text-delta', text: JSON.stringify({ passed: true, issues: [] }) }, { type: 'end' }]
    })
    const agent = new Agent(provider, { model: 'fake', initialTools: [], limits: { maxIterations: 10 } })
    const result = await agent.chat('Answer')
    expect(result).toMatchObject({ finalState: 'done', content: 'candidate' })
    expect(prep).toBe(2)
    expect(counts.preparation).toBe(2)
    expect(agent.getHistory().some(m => m.role === 'assistant' && !m.content.trim() && !m.toolCalls?.length)).toBe(false)
  })

  it('is retryable when every control retry is empty', async () => {
    const { provider } = makeProvider(() => [{ type: 'end' }])
    const agent = new Agent(provider, { model: 'fake', initialTools: [], limits: { maxIterations: 10 } })
    await expect(agent.chat('Answer')).rejects.toMatchObject({ code: 'invalid_stream', retryable: true })
    expect(agent.hasRetryableResponse()).toBe(true)
  })

  it('repairs a weak-model non-JSON preparation reply', async () => {
    let prep = 0
    const { provider, counts } = makeProvider((stage) => {
      if (stage === 'preparation' && prep++ === 0) return [{ type: 'text-delta', text: 'not json at all' }, { type: 'end' }]
      if (stage === 'preparation') return [{ type: 'text-delta', text: JSON.stringify(preparation) }, { type: 'end' }]
      if (stage === 'execution') return [{ type: 'text-delta', text: 'candidate' }, { type: 'end' }]
      if (stage === 'verify') return [{ type: 'text-delta', text: JSON.stringify({ passed: true, criterionIds: ['c1'], evidenceIds: [], issues: [] }) }, { type: 'end' }]
      return [{ type: 'text-delta', text: JSON.stringify({ passed: true, issues: [] }) }, { type: 'end' }]
    })
    const agent = new Agent(provider, { model: 'fake', initialTools: [], limits: { maxIterations: 10 } })
    const result = await agent.chat('Answer')
    expect(result).toMatchObject({ finalState: 'done', content: 'candidate' })
    expect(prep).toBe(2)
    expect(counts.preparation).toBe(2)
  })
})
describe('preparation fallback', () => {
  it('falls back to a goal contract after one failed repair of a non-empty reply instead of losing the turn', async () => {
    const { provider, counts, requests } = makeProvider((stage) => {
      if (stage === 'preparation') return [{ type: 'text-delta', text: '{"goal": "x" "taskKind"}' }, { type: 'end' }]
      if (stage === 'execution') return [{ type: 'text-delta', text: 'candidate' }, { type: 'end' }]
      if (stage === 'verify') return [{ type: 'text-delta', text: JSON.stringify({ passed: true, criterionIds: ['goal'], evidenceIds: [], issues: [] }) }, { type: 'end' }]
      return [{ type: 'text-delta', text: JSON.stringify({ passed: true, issues: [] }) }, { type: 'end' }]
    })
    const agent = new Agent(provider, { model: 'fake', initialTools: [], limits: { maxIterations: 10 } })
    const result = await agent.chat('Explain the loop')
    expect(counts.preparation).toBe(2)
    expect(result).toMatchObject({ finalState: 'done', content: 'candidate' })
    const execution = requests.flatMap(r => r.messages).filter(m => m.content.startsWith('[Loop phase: execution]') && m.content.includes('\n[Phase data]\n'))
    const prepared = JSON.parse(execution[execution.length - 1].content.split('\n[Phase data]\n')[1])
    expect(prepared.contract).toMatchObject({ taskKind: 'analysis', criteria: [{ id: 'goal', text: 'Explain the loop' }] })
  })
})
