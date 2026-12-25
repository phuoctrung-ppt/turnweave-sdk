import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, it, expect, vi } from 'vitest'
import { Agent } from './core.js'
import { ProviderError, type ModelEvent, type ModelMessage, type ModelRequest, type ProviderAdapter } from '../contracts/model.js'
import { type AgentEvent } from './events.js'
import { providerState } from '../providers/provider-state.js'

const preparation = { goal: 'Answer the actual user request', taskKind: 'analysis', criteria: [{ id: 'c1', text: 'Meet the requested outcome' }], steps: [{ id: 's1', text: 'Respond using available evidence' }], verificationStrategy: 'Check the answer against the supplied input' }
const verified = { passed: true, criterionIds: ['c1'], evidenceIds: [], issues: [] }
const reviewed = { passed: true, issues: [] }
const reply = (text: string): ModelEvent[] => [{ type: 'text-delta', text }, { type: 'end' }]
function phase(request: ModelRequest): string {
  return /^\[Loop phase: (\w+)\]/.exec([...request.messages].reverse().find(m => m.role === 'user' && m.content.startsWith('[Loop phase:'))?.content ?? '')?.[1] ?? 'execution'
}
function fixture(handler?: (stage: string, count: number, request: ModelRequest) => ModelEvent[] | undefined) {
  const requests: ModelRequest[] = []
  const counts: Record<string, number> = {}
  const provider: ProviderAdapter = { async *stream(request) {
    requests.push(structuredClone(request))
    const stage = phase(request)
    const count = counts[stage] = (counts[stage] ?? 0) + 1
    const prompt = [...request.messages].reverse().find(m => m.role === 'user' && m.content.startsWith('[Loop phase:'))!.content
    const data = JSON.parse(prompt.split('\n[Phase data]\n')[1])
    const events = handler?.(stage, count, request) ?? reply(stage === 'preparation' ? JSON.stringify(preparation) : stage === 'verify' ? JSON.stringify({ ...verified, evidenceIds: [...data.checks, ...data.observations].map((e: { id: string }) => e.id) }) : stage === 'review' ? JSON.stringify(reviewed) : 'candidate')
    for (const event of events) yield event
  } }
  return { provider, requests, counts }
}

describe('evidence lifecycle', () => {
  it('requires preparation, execution and Verify before publishing analysis once', async () => {
    const events: AgentEvent[] = []
    const f = fixture(stage => {
      if (stage === 'verify') expect(events.filter(e => e.type === 'text-delta')).toEqual([])
      return undefined
    })
    const agent = new Agent(f.provider, { model: 'fake', initialTools: [], onEvent: e => events.push(e) })
    await expect(agent.chat('Answer this question')).resolves.toMatchObject({ content: 'candidate', finalState: 'done', iterations: 3 })
    expect(f.requests.map(phase)).toEqual(['preparation', 'execution', 'verify'])
    expect(f.requests.filter(r => phase(r) !== 'execution').every(r => r.tools.length === 0)).toBe(true)
    expect(events.filter(e => e.type === 'text-delta')).toEqual([{ type: 'text-delta', text: 'candidate' }])
  })

  it.each(['verify'])('returns to Execute after a failed %s and verifies the replacement candidate', async rejectedStage => {
    let candidates = 0
    const published: string[] = []
    const f = fixture((stage, count) => {
      if (stage === rejectedStage && count === 1) return reply(JSON.stringify(stage === 'verify' ? { ...verified, passed: false, issues: ['missing requested detail'] } : { passed: false, issues: ['missing requested detail'] }))
      if (stage === 'execution') return reply(++candidates === 1 ? 'incomplete' : 'fixed answer')
      return undefined
    })
    const agent = new Agent(f.provider, { model: 'fake', initialTools: [], onEvent: e => { if (e.type === 'text-delta') published.push(e.text) } })
    await expect(agent.chat('Answer fully')).resolves.toMatchObject({ content: 'fixed answer', finalState: 'done' })
    expect(published).toEqual(['fixed answer'])
    expect(f.counts.verify).toBe(2)
    expect(f.counts.review ?? 0).toBe(0)
  })

  it('never completes an implementation candidate without real check evidence', async () => {
    const f = fixture(stage => stage === 'preparation' ? reply(JSON.stringify({ ...preparation, taskKind: 'implementation' })) : undefined)
    const agent = new Agent(f.provider, { model: 'fake', initialTools: [], limits: { maxIterations: 5 } })
    await expect(agent.chat('Implement and test')).resolves.toMatchObject({ finalState: 'stopped', stopReason: 'no_progress', content: '' })
    expect(f.counts.verify ?? 0).toBe(0)
  })

  it('tells the user why a draft answer was held back', async () => {
    const events: AgentEvent[] = []
    const f = fixture(stage => stage === 'preparation' ? reply(JSON.stringify({ ...preparation, taskKind: 'implementation' })) : undefined)
    const agent = new Agent(f.provider, { model: 'fake', initialTools: [], limits: { maxIterations: 3 }, onEvent: e => events.push(e) })
    await agent.chat('Implement and test')
    const notices = events.filter(e => e.type === 'progress').map(e => (e as { message: string }).message)
    expect(notices.length).toBeGreaterThan(0)
    expect(notices[0]).toMatch(/^Not done yet: .*check/i)
    expect(events.filter(e => e.type === 'text-delta')).toEqual([])
  })

  it.each(['preparation', 'verify'])('asks again when the model calls a tool during %s', async toolStage => {
    const f = fixture((stage, count) => stage === toolStage && count === 1 ? [
      { type: 'tool-call-delta', id: 'forbidden', name: 'write_file', argumentsDelta: JSON.stringify({ path: 'x', content: 'no' }) }, { type: 'end' },
    ] : undefined)
    const agent = new Agent(f.provider, { model: 'fake', initialTools: [] })
    await expect(agent.chat('Answer')).resolves.toMatchObject({ content: 'candidate', finalState: 'done' })
    expect(f.counts[toolStage]).toBe(2)
    expect(agent.getHistory()).toContainEqual(expect.objectContaining({ role: 'tool', toolCallId: 'forbidden', toolSuccess: false }))
  })

  it('rejects tools in preparation while retaining signed assistant state and a paired rejection', async () => {
    const call = { id: 'forbidden', name: 'write_file', arguments: { path: 'must-not-exist', content: 'no' } }
    const content = JSON.stringify(preparation)
    const opaque = providerState('fixture', 'https://fixture.invalid', 'fake', [{ arbitrary: 'signed' }], content, [call])
    const provider: ProviderAdapter = { async *stream() {
      yield { type: 'text-delta', text: content }
      yield { type: 'tool-call-delta', id: call.id, name: call.name, argumentsDelta: JSON.stringify(call.arguments) }
      yield { type: 'end', providerState: opaque }
    } }
    const agent = new Agent(provider, { model: 'fake', initialTools: [], limits: { maxIterations: 4 } })
    await expect(agent.chat('Answer')).rejects.toMatchObject({ code: 'invalid_stream' })
    expect(agent.getHistory()).toContainEqual(expect.objectContaining({ role: 'assistant', content, toolCalls: [call], providerState: opaque }))
    expect(agent.getHistory()).toContainEqual(expect.objectContaining({ role: 'tool', toolCallId: call.id, toolSuccess: false }))
  })

  it('preserves consumed iterations when retrying the failed phase', async () => {
    let execution = 0
    const f = fixture(stage => {
      if (stage === 'execution' && execution++ === 0) throw new ProviderError('unavailable', 'temporary', true)
      return undefined
    })
    const agent = new Agent(f.provider, { model: 'fake', initialTools: [], limits: { maxIterations: 3 } })
    await expect(agent.chat('Answer')).rejects.toMatchObject({ retryable: true })
    await expect(agent.retryLastResponse()).resolves.toMatchObject({ finalState: 'stopped', stopReason: 'max_iterations', iterations: 3 })
    expect(f.counts.preparation).toBe(1)
    expect(f.requests).toHaveLength(3)
  })

  it('fails closed for malformed Verify replies instead of publishing the candidate', async () => {
    const published: string[] = []
    const f = fixture(stage => stage === 'verify' ? reply('looks good') : undefined)
    const agent = new Agent(f.provider, { model: 'fake', initialTools: [], onEvent: e => { if (e.type === 'text-delta') published.push(e.text) } })
    await expect(agent.chat('Answer')).rejects.toMatchObject({ code: 'invalid_stream' })
    expect(published).toEqual([])
  })
})


describe('evidence freshness at runtime', () => {
  it('requires checks after an analysis shell action actually changes source inputs', async () => {
    const root = mkdtempSync(join(tmpdir(), 'loop-evidence-'))
    try {
      const f = fixture((stage, count) => stage === 'execution' && count === 1 ? [
        { type: 'tool-call-delta', id: 'shell-edit', name: 'run_command', argumentsDelta: '{}' }, { type: 'end' },
      ] : undefined)
      const agent = new Agent(f.provider, { model: 'fake', approveToolCall: async () => true, workspaceRoot: root, limits: { maxIterations: 5 }, initialTools: [{
        name: 'run_command', description: 'shell', effect: 'execute', inputSchema: { type: 'object' },
        async execute() { writeFileSync(join(root, 'source.ts'), 'changed'); return { ok: true, output: 'changed' } },
      }] })
      expect(await agent.chat('Analyze')).toMatchObject({ finalState: 'stopped', content: '' })
      expect(f.counts.verify ?? 0).toBe(0)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('returns to Execute if a child report arrives before a gate request', async () => {
    let report = ''
    const f = fixture(stage => {
      return undefined
    })
    const agent = new Agent(f.provider, { model: 'fake', initialTools: [], limits: { maxIterations: 5 }, onEvent: event => { if (event.type === 'loop-phase' && event.phase === 'verifying') report = 'new child evidence' }, takePendingContext: () => { const pending = report; report = ''; return pending } })
    expect(await agent.chat('Answer')).toMatchObject({ finalState: 'stopped', content: '' })
    expect(f.counts.verify ?? 0).toBe(0)
  })
})

describe('lifecycle checkpoints', () => {
  it('restores a retryable Verify failure with the original candidate, counters and phase', async () => {
    const f = fixture(stage => { if (stage === 'verify') throw new ProviderError('unavailable', 'retry Verify', true); return undefined })
    const first = new Agent(f.provider, { model: 'fake', initialTools: [], limits: { maxIterations: 5 } })
    await expect(first.chat('Answer')).rejects.toMatchObject({ retryable: true })
    const saved = JSON.parse(JSON.stringify(first.getLoopSnapshot()))
    const next = fixture()
    const restored = new Agent(next.provider, { model: 'fake', initialTools: [] })
    restored.restoreHistory(first.getHistory().slice(1))
    restored.restoreLoopSnapshot(saved)
    expect(restored.hasRetryableResponse()).toBe(true)
    expect(await restored.retryLastResponse()).toMatchObject({ content: 'candidate', iterations: 4, finalState: 'done' })
    expect(next.requests.map(phase)).toEqual(['verify'])
  })

  it.each(['verify', 'review'] as const)('returns to Execute when a %s checkpoint has a stale candidate', async stage => {
    const f = fixture(s => { if (s === 'verify') throw new ProviderError('unavailable', 'retry Verify', true); return undefined })
    const first = new Agent(f.provider, { model: 'fake', initialTools: [], limits: { maxIterations: 5 } })
    await expect(first.chat('Answer')).rejects.toMatchObject({ retryable: true })
    const saved = JSON.parse(JSON.stringify(first.getLoopSnapshot()))
    saved.stage = stage
    saved.state.name = stage === 'verify' ? 'verifying' : 'reviewing'
    saved.candidate.revision += 1
    const next = fixture()
    const restored = new Agent(next.provider, { model: 'fake', initialTools: [], limits: { maxIterations: 8 } })
    restored.restoreHistory(first.getHistory().slice(1))
    restored.restoreLoopSnapshot(saved)
    expect(await restored.retryLastResponse()).toMatchObject({ content: 'candidate', finalState: 'done' })
    expect(next.requests.map(phase)).toEqual(['execution', 'verify'])
  })

  it('checkpoints an admitted action before executing it and pauses interrupted restoration', async () => {
    let saved: any
    let history: any
    let executed = 0
    let admittedSnapshot: any
    let admittedHistory: any
    const f = fixture((stage, count) => stage === 'execution' && count === 1 ? [
      { type: 'tool-call-delta', id: 'action', name: 'probe', argumentsDelta: '{}' }, { type: 'end' },
    ] : undefined)
    const first = new Agent(f.provider, { model: 'fake', initialTools: [{ name: 'probe', description: 'read', effect: 'read', inputSchema: { type: 'object' }, async execute() {
      executed++
      admittedSnapshot = saved
      admittedHistory = history
      return { ok: true, output: 'read' }
    } }], checkpoint: async (snapshot, messages) => { saved = JSON.parse(JSON.stringify(snapshot)); history = structuredClone(messages) } })
    await first.chat('inspect')
    expect(executed).toBe(1)
    expect(admittedSnapshot?.state.toolCallCount).toBe(1)
    expect(admittedHistory.some((m: any) => m.role === 'assistant' && m.toolCalls?.[0]?.id === 'action')).toBe(true)
    const restored = new Agent(f.provider, { model: 'fake', initialTools: [] })
    restored.restoreHistory(admittedHistory)
    restored.restoreLoopSnapshot(admittedSnapshot)
    expect(restored.hasRetryableResponse()).toBe(false)
  })
})

it('enforces an implementation workflow requirement even if preparation misclassifies it as analysis', async () => {
  const f = fixture()
  const agent = new Agent(f.provider, { model: 'fake', initialTools: [], limits: { maxIterations: 5 } })
  const result = await agent.chat('Implement workflow task', undefined, undefined, 'implementation')
  expect(result).toMatchObject({ finalState: 'stopped', content: '', stopReason: 'no_progress' })
  expect(f.counts.verify ?? 0).toBe(0)
})

it('checkpoints immutable message objects so unchanged history keeps its identity', async () => {
  const batches: (readonly ModelMessage[])[] = []
  const f = fixture()
  const agent = new Agent(f.provider, { model: 'fake', initialTools: [], checkpoint: async (_snapshot, messages) => { batches.push(messages) } })
  await agent.chat('Answer')
  const [first, last] = [batches[0], batches.at(-1)!]
  expect(last[0]).toBe(first[0])
  const published = last.find(m => m.role === 'assistant' && m.content === 'candidate')!
  expect(published.internal).toBeUndefined()
  // The candidate published by completion is a new object; earlier checkpoints keep the internal draft.
  expect(batches.some(batch => batch.some(m => m.role === 'assistant' && m.content === 'candidate' && m.internal))).toBe(true)
})

it('publishes a failed stop for a non-retryable provider error but keeps retryable errors resumable', async () => {
  for (const retryable of [false, true]) {
    const events: AgentEvent[] = []
    const f = fixture(stage => { if (stage === 'execution') throw new ProviderError('unavailable', 'broken', retryable); return undefined })
    const agent = new Agent(f.provider, { model: 'fake', initialTools: [], onEvent: e => events.push(e) })
    await expect(agent.chat('Answer')).rejects.toMatchObject({ retryable })
    expect(events.filter(e => e.type === 'loop-stopped')).toEqual(retryable ? [] : [expect.objectContaining({ reason: 'failed' })])
    expect(agent.getLoopSnapshot()!.state.name).toBe(retryable ? 'executing' : 'stopped')
  }
})

it('ignores evidence from a tool that finishes after its turn was aborted', async () => {
  const root = mkdtempSync(join(tmpdir(), 'abandoned-tool-'))
  const abort = new AbortController()
  let release!: () => void
  const released = new Promise<void>(resolve => { release = resolve })
  let checkpoints = 0
  try {
    const f = fixture((stage, count) => stage === 'execution' && count === 1 ? [
      { type: 'tool-call-delta', id: 'slow', name: 'slow_write', argumentsDelta: '{}' }, { type: 'end' },
    ] : undefined)
    const agent = new Agent(f.provider, { model: 'fake', workspaceRoot: root, approveToolCall: async () => true, checkpoint: async () => { checkpoints++ } })
    agent.registerTool({ name: 'slow_write', description: 'ignores cancellation', effect: 'write', mutation: 'workspace', inputSchema: { type: 'object' }, async execute() {
      abort.abort()
      await released
      writeFileSync(join(root, 'late.txt'), 'late')
      return { ok: true, output: 'late write' }
    } })
    expect(await agent.chat('Write', abort.signal)).toMatchObject({ stopReason: 'aborted' })
    const revision = agent.getLoopSnapshot()!.controller.revision
    const checkpointsAtStop = checkpoints
    release()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(agent.getLoopSnapshot()!.controller.revision).toBe(revision)
    expect(checkpoints).toBe(checkpointsAtStop)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('asks preparation again when a required implementation kind lacks criteria instead of crashing', async () => {
  const answer = { goal: 'Reply', taskKind: 'answer', criteria: [], steps: [], verificationStrategy: 'none' }
  const f = fixture((stage, count) => stage === 'preparation' && count === 1 ? reply(JSON.stringify(answer)) : undefined)
  const agent = new Agent(f.provider, { model: 'fake', initialTools: [], limits: { maxIterations: 6 } })
  const result = await agent.chat('Implement workflow task', undefined, undefined, 'implementation')
  expect(f.counts.preparation).toBe(2)
  expect(f.requests[1].messages.at(-1)?.content).toContain('implementation')
  expect(result).toMatchObject({ finalState: 'stopped', stopReason: 'no_progress' })
})

it('executes pending integration through the guarded parent dispatcher and requires fresh parent checks', async () => {
  const root = mkdtempSync(join(tmpdir(), 'parent-integration-'))
  let pending = true
  let offered = false
  let admittedPhase: string | undefined
  try {
    const f = fixture((stage, count) => stage === 'execution' && count === 1 ? [
      { type: 'tool-call-delta', id: 'check', name: 'run_command', argumentsDelta: JSON.stringify({ command: 'node --test check.test.cjs' }) }, { type: 'end' },
    ] : stage === 'verify' ? reply(JSON.stringify({ ...verified, evidenceIds: ['check'] })) : undefined)
    writeFileSync(join(root, 'check.test.cjs'), "require('node:test')('integration', () => require('node:assert/strict').equal(require('node:fs').readFileSync('integrated.txt','utf8'), 'child change'))")
    const agent = new Agent(f.provider, { model: 'fake', workspaceRoot: root, approveToolCall: async () => true,
      takePendingActions: () => { if (offered || !pending) return []; offered = true; return [{ id: 'integrate', name: 'integrate_agent', arguments: {} }] },
      hasPendingActions: () => pending,
    })
    agent.registerTool({ name: 'integrate_agent', description: 'integrate child', effect: 'write', mutation: 'workspace', inputSchema: { type: 'object' }, async execute(_input, context) {
      admittedPhase = context.executeContext?.phase
      writeFileSync(join(root, 'integrated.txt'), 'child change'); pending = false
      return { ok: true, output: 'integrated' }
    } })
    expect(await agent.chat('Apply child work')).toMatchObject({ finalState: 'done', content: 'candidate', toolCallCount: 2 })
    expect(admittedPhase).toBe('executing')
    expect(agent.getHistory().filter(m => m.role === 'tool').map(m => m.toolCallId)).toEqual(['integrate', 'check'])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('shares request/tool allowances with descendants without resetting the original deadline', async () => {
  const f = fixture()
  let allowance: ReturnType<Agent['taskAllowance']>
  const agent = new Agent(f.provider, { model: 'fake', initialTools: [], limits: { maxIterations: 5, maxToolCalls: 3 }, onEvent: event => {
    if (event.type === 'loop-phase' && event.phase === 'verifying' && !allowance) {
      allowance = agent.taskAllowance()
      allowance!.reserveRequest(); allowance!.reserveRequest(); allowance!.reserveRequest()
      allowance!.reserveTool()
    }
  } })
  expect(await agent.chat('Answer')).toMatchObject({ finalState: 'stopped', stopReason: 'max_iterations', iterations: 5, toolCallCount: 1, content: '' })
  expect(f.requests.map(phase)).toEqual(['preparation', 'execution'])
  expect(allowance!.deadlineAt).toBe(agent.getLoopSnapshot()!.state.startedAt + 600_000_000)
})

it('invalidates a successful check when an external edit precedes a later read', async () => {
  const root = mkdtempSync(join(tmpdir(), 'external-after-check-'))
  try {
    writeFileSync(join(root, 'source.txt'), 'before')
    writeFileSync(join(root, 'check.test.cjs'), "require('node:test')('source', () => require('node:assert/strict').equal(require('node:fs').readFileSync('source.txt','utf8'), 'before'))")
    const f = fixture((stage, count) => {
      if (stage === 'preparation') return reply(JSON.stringify({ ...preparation, taskKind: 'implementation' }))
      if (stage === 'verify') return reply(JSON.stringify({ ...verified, evidenceIds: ['check'] }))
      if (stage !== 'execution') return undefined
      if (count === 1) return [{ type: 'tool-call-delta', id: 'check', name: 'run_command', argumentsDelta: JSON.stringify({ command: 'node --test check.test.cjs' }) }, { type: 'end' }]
      if (count === 2) {
        writeFileSync(join(root, 'source.txt'), 'external edit')
        return [{ type: 'tool-call-delta', id: 'read', name: 'read_file', argumentsDelta: JSON.stringify({ path: 'source.txt' }) }, { type: 'end' }]
      }
      return undefined
    })
    const agent = new Agent(f.provider, { model: 'fake', workspaceRoot: root, limits: { maxIterations: 6 }, approveToolCall: async () => true })
    expect(await agent.chat('Verify current workspace')).toMatchObject({ finalState: 'stopped', content: '' })
    expect(f.counts.verify ?? 0).toBe(0)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('does not relabel a check executed in another directory as root-workspace evidence', async () => {
  const root = mkdtempSync(join(tmpdir(), 'root-scope-'))
  const other = join(root, 'other'); mkdirSync(other)
  try {
    writeFileSync(join(other, 'check.test.cjs'), "require('node:test')('unrelated', () => {})")
    const f = fixture((stage, count) => stage === 'preparation' ? reply(JSON.stringify({ ...preparation, taskKind: 'implementation' }))
      : stage === 'execution' && count === 1 ? [{ type: 'tool-call-delta', id: 'check-other', name: 'run_command', argumentsDelta: JSON.stringify({ command: 'node --test check.test.cjs', cwd: other }) }, { type: 'end' }]
      : stage === 'verify' ? reply(JSON.stringify({ ...verified, evidenceIds: ['check-other'] })) : undefined)
    const agent = new Agent(f.provider, { model: 'fake', workspaceRoot: root, limits: { maxIterations: 5 }, approveToolCall: async () => true })
    expect(await agent.chat('Implement here')).toMatchObject({ finalState: 'stopped', content: '' })
    expect(f.counts.verify ?? 0).toBe(0)
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(other, { recursive: true, force: true }) }
})


it('preserves an inherited deadline when restoring a retryable gate', async () => {
  const now = Date.now()
  const firstProvider = fixture(stage => { if (stage === 'verify') throw new ProviderError('unavailable', 'retry Verify', true); return undefined })
  const first = new Agent(firstProvider.provider, { model: 'fake', initialTools: [], deadlineAt: now + 10_000 })
  await expect(first.chat('Answer')).rejects.toThrow('retry Verify')
  const next = fixture()
  const restored = new Agent(next.provider, { model: 'fake', initialTools: [] })
  restored.restoreHistory(first.getHistory().slice(1))
  restored.restoreLoopSnapshot(JSON.parse(JSON.stringify(first.getLoopSnapshot())))
  const time = vi.spyOn(Date, 'now').mockReturnValue(now + 20_000)
  try {
    expect(await restored.retryLastResponse()).toMatchObject({ content: '', finalState: 'stopped', stopReason: 'timeout', iterations: 3 })
    expect(next.requests).toHaveLength(0)
  } finally { time.mockRestore() }
})

it.each(['verify'])('stops without publishing when cancelled during %s', async gate => {
  const abort = new AbortController()
  const published: string[] = []
  const f = fixture(stage => { if (stage === gate) abort.abort(); return undefined })
  const agent = new Agent(f.provider, { model: 'fake', initialTools: [], onEvent: event => { if (event.type === 'text-delta') published.push(event.text) } })
  expect(await agent.chat('Answer', abort.signal)).toMatchObject({ content: '', finalState: 'stopped', stopReason: 'aborted' })
  expect(published).toEqual([])
})

describe('evidence references', () => {
  const lookup = { name: 'lookup', description: 'look up', effect: 'read' as const, inputSchema: { type: 'object' },
    async execute() { return { ok: true as const, output: 'found' } } }
  const verifyData = (request: ModelRequest) => JSON.parse([...request.messages].reverse()
    .find(m => m.role === 'user' && m.content.startsWith('[Loop phase: verify]'))!.content.split('\n[Phase data]\n')[1])
  function run(verdict: Record<string, unknown>) {
    const f = fixture((stage, count) => stage === 'execution' && count === 1
      ? [{ type: 'tool-call-delta', id: 'call_Abc123', name: 'lookup', argumentsDelta: JSON.stringify({ path: 'src/a.ts' }) }, { type: 'end' }]
      : stage === 'verify' && count === 1 ? reply(JSON.stringify({ ...verified, ...verdict })) : undefined)
    const agent = new Agent(f.provider, { model: 'fake', initialTools: [], limits: { maxConsecutiveRejections: 1 } })
    agent.registerTool(lookup)
    return { f, result: agent.chat('Find it') }
  }

  it('lists evidence under short references with the tool and target it came from', async () => {
    const { f, result } = run({ evidenceIds: ['E1'] })
    await expect(result).resolves.toMatchObject({ finalState: 'done', content: 'candidate' })
    expect(verifyData(f.requests.find(r => phase(r) === 'verify')!).observations).toEqual([{ id: 'E1', call: 'call_Abc123', tool: 'lookup', target: 'src/a.ts' }])
    expect(f.counts.verify).toBe(1)
  })

  it('accepts the original call id and a near copy of it', async () => {
    for (const id of ['call_Abc123', 'call-abc123']) {
      const { f, result } = run({ evidenceIds: [id] })
      await expect(result).resolves.toMatchObject({ finalState: 'done' })
      expect(f.counts.verify).toBe(1)
    }
  })

  it('still rejects evidence that does not exist', async () => {
    const { result } = run({ evidenceIds: ['E9'] })
    await expect(result).resolves.toMatchObject({ finalState: 'stopped', stopReason: 'no_progress' })
  })

  it('treats a passed verdict without criteria as covering a single criterion', async () => {
    const { f, result } = run({ criterionIds: [], evidenceIds: ['E1'] })
    await expect(result).resolves.toMatchObject({ finalState: 'done' })
    expect(f.counts.verify).toBe(1)
  })
})

describe('control echo in execution', () => {
  it('does not take a reply that only repeats control JSON as the answer', async () => {
    const f = fixture((stage, count) => stage === 'execution' && count === 1
      ? reply(JSON.stringify(preparation)) : undefined)
    const agent = new Agent(f.provider, { model: 'fake', initialTools: [] })
    await expect(agent.chat('Answer this')).resolves.toMatchObject({ content: 'candidate', finalState: 'done' })
    expect(f.counts.execution).toBe(2)
    expect(f.counts.verify).toBe(1)
  })

  it('answers with the prose before an echoed phase prompt', async () => {
    const f = fixture(stage => stage === 'execution' ? reply('The answer.\n\n[Phase data]\n{"originalGoal":"Answer this"}') : undefined)
    const agent = new Agent(f.provider, { model: 'fake', initialTools: [] })
    await expect(agent.chat('Answer this')).resolves.toMatchObject({ content: 'The answer.', finalState: 'done' })
    expect(JSON.stringify(f.requests.at(-1)!.messages)).not.toContain('originalGoal\\":\\"Answer this\\"}')
  })
})

describe('compact phase data', () => {
  it('sends the goal and tool names only where the model has no other copy of them', async () => {
    const f = fixture()
    await new Agent(f.provider, { model: 'fake', initialTools: [] }).chat('Answer this')
    const data = (stage: string) => JSON.parse([...f.requests.find(r => phase(r) === stage)!.messages].reverse()
      .find(m => m.role === 'user' && m.content.startsWith(`[Loop phase: ${stage}]`))!.content.split('\n[Phase data]\n')[1])
    expect(data('preparation')).toHaveProperty('originalGoal', 'Answer this')
    expect(data('preparation')).toHaveProperty('tools')
    for (const stage of ['execution', 'verify']) {
      for (const key of ['originalGoal', 'tools', 'candidate', 'revision']) expect(data(stage)).not.toHaveProperty(key)
    }
  })
})

describe('contract in phase data', () => {
  const data = (requests: ModelRequest[], stage: string) => JSON.parse([...requests.find(r => phase(r) === stage)!.messages].reverse()
    .find(m => m.role === 'user' && m.content.startsWith(`[Loop phase: ${stage}]`))!.content.split('\n[Phase data]\n')[1])

  it('points to the preparation reply instead of repeating the contract it states', async () => {
    const f = fixture()
    await new Agent(f.provider, { model: 'fake', initialTools: [] }).chat('Answer this')
    expect(data(f.requests, 'execution').contract).toEqual({ taskKind: 'analysis', see: expect.any(String) })
    expect(data(f.requests, 'verify').contract).toEqual({ taskKind: 'analysis', criteria: preparation.criteria, see: expect.any(String) })
  })

  it('sends the full contract when the reply does not state it as normalized', async () => {
    // Plain-string criteria get runtime ids the model never wrote.
    const f = fixture(stage => stage === 'preparation' ? reply(JSON.stringify({ ...preparation, criteria: ['Meet the requested outcome'], steps: ['Respond'] })) : undefined)
    await new Agent(f.provider, { model: 'fake', initialTools: [] }).chat('Answer this')
    expect(data(f.requests, 'execution').contract).toMatchObject({ goal: preparation.goal, steps: [expect.objectContaining({ text: 'Respond' })] })
  })
})

describe('rejection progress', () => {
  const lookup = { name: 'lookup', description: 'look up', effect: 'read' as const, inputSchema: { type: 'object' },
    async execute() { return { ok: true as const, output: 'found' } } }
  const rejected = reply(JSON.stringify({ ...verified, passed: false, issues: ['not supported'] }))

  it('stops after three rejections when the model only repeats the same reads', async () => {
    const f = fixture((stage, count) => stage === 'execution'
      ? count % 2 === 1 ? [{ type: 'tool-call-delta', id: `r${count}`, name: 'lookup', argumentsDelta: '{"path":"a.ts"}' }, { type: 'end' }] : reply('answer')
      : stage === 'verify' ? rejected : undefined)
    const agent = new Agent(f.provider, { model: 'fake', initialTools: [], limits: { maxRepeatedToolSignature: 50 } })
    agent.registerTool(lookup)
    await expect(agent.chat('Find it')).resolves.toMatchObject({ finalState: 'stopped', stopReason: 'no_progress' })
    expect(f.counts.verify).toBe(3)
  })

  it('keeps going while each round reads something new', async () => {
    const f = fixture((stage, count) => stage === 'execution'
      ? count % 2 === 1 ? [{ type: 'tool-call-delta', id: `r${count}`, name: 'lookup', argumentsDelta: JSON.stringify({ path: `f${count}.ts` }) }, { type: 'end' }] : reply('answer')
      : stage === 'verify' && count <= 4 ? rejected : undefined)
    const agent = new Agent(f.provider, { model: 'fake', initialTools: [] })
    agent.registerTool(lookup)
    await expect(agent.chat('Find it')).resolves.toMatchObject({ finalState: 'done' })
    expect(f.counts.verify).toBe(5)
  })

  it('does not verify an implementation answer given before any tool ran', async () => {
    const implementation = { ...preparation, taskKind: 'implementation' }
    const prompts: string[] = []
    const f = fixture((stage, count, request) => {
      if (stage === 'preparation') return reply(JSON.stringify(implementation))
      if (stage !== 'execution') return undefined
      prompts.push(request.messages.filter(m => m.role === 'user').at(-1)!.content)
      return count === 1 ? reply('I would add the function.') : count === 2
        ? [{ type: 'tool-call-delta', id: 'w1', name: 'lookup', argumentsDelta: '{"path":"a.ts"}' }, { type: 'end' }] : reply('done')
    })
    const agent = new Agent(f.provider, { model: 'fake', initialTools: [] })
    agent.registerTool(lookup)
    await agent.chat('Add the function')
    expect(f.requests.map(phase).slice(0, 3)).toEqual(['preparation', 'execution', 'execution'])
    expect(prompts[1]).toMatch(/no tool has run yet/i)
  })

  it('does not verify an analysis answer given before any tool ran', async () => {
    const prompts: string[] = []
    const f = fixture((stage, count, request) => {
      if (stage === 'preparation') return reply(JSON.stringify({ ...preparation, taskKind: 'analysis' }))
      if (stage !== 'execution') return undefined
      prompts.push(request.messages.filter(m => m.role === 'user').at(-1)!.content)
      return count === 1 ? reply('It is probably called in the loop.') : count === 2
        ? [{ type: 'tool-call-delta', id: 'a1', name: 'lookup', argumentsDelta: '{"path":"a.ts"}' }, { type: 'end' }] : reply('It is called in a.ts.')
    })
    const agent = new Agent(f.provider, { model: 'fake', initialTools: [] })
    agent.registerTool(lookup)
    await expect(agent.chat('Where is it called?')).resolves.toMatchObject({ finalState: 'done' })
    expect(f.requests.map(phase).slice(0, 4)).toEqual(['preparation', 'execution', 'execution', 'execution'])
    expect(prompts[1]).toMatch(/asks about the workspace/i)
  })

  it('answers small talk without a preparation request, but prepares "ok"', async () => {
    const f = fixture(stage => stage === 'execution' ? reply('Hello!') : undefined)
    const agent = new Agent(f.provider, { model: 'fake', initialTools: [] })
    await expect(agent.chat('Hi there!')).resolves.toMatchObject({ finalState: 'done', content: 'Hello!', iterations: 1 })
    expect(f.requests.map(phase)).toEqual(['execution'])
    await agent.chat('ok')
    expect(f.requests.map(phase)[1]).toBe('preparation')
  })

  it('lets a fallback contract answer without tools', async () => {
    const f = fixture(stage => stage === 'preparation' ? reply('not json') : stage === 'execution' ? reply('Hello!')
      : stage === 'verify' ? reply(JSON.stringify({ passed: true, criterionIds: ['goal'], evidenceIds: [], issues: [] })) : undefined)
    const agent = new Agent(f.provider, { model: 'fake', initialTools: [] })
    agent.registerTool(lookup)
    await expect(agent.chat('hi')).resolves.toMatchObject({ finalState: 'done' })
    expect(f.counts.execution).toBe(1)
  })
})

describe('edits made outside the agent', () => {
  function workspace() {
    const root = mkdtempSync(join(tmpdir(), 'loop-external-'))
    writeFileSync(join(root, 'a.ts'), 'export const a = 1\n')
    writeFileSync(join(root, 'b.ts'), 'export const b = 1\n')
    return root
  }
  const reader = (root: string) => ({ name: 'read_file', description: 'read', effect: 'read' as const, inputSchema: { type: 'object' },
    async execute(input: unknown) { return { ok: true as const, output: `content of ${(input as { path: string }).path}` } } })
  function run(root: string, edit: string) {
    const f = fixture((stage, count) => {
      if (stage === 'execution') return count === 1 ? [{ type: 'tool-call-delta', id: `read${count}`, name: 'read_file', argumentsDelta: '{"path":"a.ts"}' }, { type: 'end' }] : reply(`answer ${count}`)
      // The user edits a file while the answer is being judged.
      if (stage === 'verify' && count === 1) writeFileSync(join(root, edit), 'export const edited = 2\n')
      return undefined
    })
    const agent = new Agent(f.provider, { model: 'fake', workspaceRoot: root, initialTools: [reader(root)], limits: { maxIterations: 8 } })
    return { f, agent }
  }

  it('keeps an analysis answer when the edited file was never read', async () => {
    const root = workspace()
    try {
      const { f, agent } = run(root, 'b.ts')
      await expect(agent.chat('Analyze a.ts')).resolves.toMatchObject({ finalState: 'done', content: 'answer 2' })
      expect(f.counts.verify).toBe(1)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('names a changed file the answer was built from', async () => {
    const root = workspace()
    try {
      const { f, agent } = run(root, 'a.ts')
      await agent.chat('Analyze a.ts')
      const retry = f.requests.find(request => phase(request) === 'execution' && request.messages.some(m => m.content.includes('Changed outside the agent since you read them: a.ts')))
      expect(retry).toBeDefined()
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})

describe('stopping without a verified answer', () => {
  it('hands the last held-back draft to the stop event', async () => {
    const lookup = { name: 'lookup', description: 'look up', effect: 'read' as const, inputSchema: { type: 'object' },
      async execute() { return { ok: true as const, output: 'found' } } }
    const rejected = reply(JSON.stringify({ ...verified, passed: false, issues: ['not supported'] }))
    const f = fixture((stage, count) => stage === 'execution'
      ? count % 2 === 1 ? [{ type: 'tool-call-delta', id: `r${count}`, name: 'lookup', argumentsDelta: '{"path":"a.ts"}' }, { type: 'end' }] : reply(`draft ${count}`)
      : stage === 'verify' ? rejected : undefined)
    const events: AgentEvent[] = []
    const agent = new Agent(f.provider, { model: 'fake', initialTools: [], limits: { maxRepeatedToolSignature: 50 }, onEvent: event => events.push(event) })
    agent.registerTool(lookup)
    await expect(agent.chat('Find it')).resolves.toMatchObject({ stopReason: 'no_progress', content: '' })
    expect(events.find(event => event.type === 'loop-stopped')).toMatchObject({ reason: 'no_progress', draft: 'draft 6' })
  })
})

describe('tools offered per request', () => {
  const tool = (name: string, effect: 'read' | 'write') => ({ name, description: name, effect, inputSchema: { type: 'object' },
    async execute() { return { ok: true as const, output: 'ok' } } })
  async function offered(taskKind: string, hasSubagents?: () => boolean, mode?: 'plan') {
    const f = fixture(stage => stage === 'preparation' ? reply(JSON.stringify({ ...preparation, taskKind })) : undefined)
    const agent = new Agent(f.provider, { model: 'fake', mode, initialTools: [tool('lookup', 'read'), tool('write_file', 'write'), tool('str_replace', 'write'), tool('apply_patch', 'write'), tool('delete_file', 'write'), tool('cancel_agent', 'read')], limits: { maxIterations: 3 }, hasSubagents })
    await agent.chat('Do it')
    return f.requests.find(request => phase(request) === 'execution')!.tools.map(spec => spec.name)
  }

  it('keeps only the document write tools for analysis, and every write tool for implementation', async () => {
    const analysis = await offered('analysis')
    expect(analysis).toEqual(expect.arrayContaining(['write_file', 'str_replace']))
    expect(analysis).not.toContain('apply_patch')
    expect(analysis).not.toContain('delete_file')
    expect(await offered('implementation')).toEqual(expect.arrayContaining(['write_file', 'str_replace', 'apply_patch', 'delete_file']))
  })

  it('offers no write tool in plan mode', async () => {
    const tools = await offered('analysis', undefined, 'plan')
    expect(tools).toContain('lookup')
    expect(tools.filter(name => ['write_file', 'str_replace', 'apply_patch', 'delete_file'].includes(name))).toEqual([])
  })

  it('offers subagent management only once a subagent exists', async () => {
    expect(await offered('analysis', () => false)).not.toContain('cancel_agent')
    expect(await offered('analysis', () => true)).toContain('cancel_agent')
    expect(await offered('analysis')).toContain('cancel_agent')
  })
})

it('accepts a && chain of checks as completion evidence after an edit', async () => {
  const root = mkdtempSync(join(tmpdir(), 'chain-check-'))
  try {
    writeFileSync(join(root, 'check.test.cjs'), "require('node:test')('source', () => require('node:assert/strict').equal(require('node:fs').readFileSync('source.js','utf8'), 'after'))")
    const f = fixture((stage, count) => {
      if (stage === 'preparation') return reply(JSON.stringify({ ...preparation, taskKind: 'implementation' }))
      if (stage !== 'execution') return undefined
      if (count === 1) return [{ type: 'tool-call-delta', id: 'edit', name: 'write_file', argumentsDelta: JSON.stringify({ path: 'source.js', content: 'after' }) }, { type: 'end' }]
      if (count === 2) return [{ type: 'tool-call-delta', id: 'check', name: 'run_command', argumentsDelta: JSON.stringify({ command: 'node --test check.test.cjs && node --test check.test.cjs' }) }, { type: 'end' }]
      return undefined
    })
    const agent = new Agent(f.provider, { model: 'fake', workspaceRoot: root, limits: { maxIterations: 8 }, approveToolCall: async () => true })
    expect(await agent.chat('Change the source')).toMatchObject({ finalState: 'done', content: 'candidate' })
    expect(f.counts.verify).toBe(1)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('tells the model which command shape counts when only a filtered check ran', async () => {
  const root = mkdtempSync(join(tmpdir(), 'filtered-check-'))
  try {
    writeFileSync(join(root, 'check.test.cjs'), "require('node:test')('ok', () => {})")
    const f = fixture((stage, count) => {
      if (stage === 'preparation') return reply(JSON.stringify({ ...preparation, taskKind: 'implementation' }))
      if (stage !== 'execution') return undefined
      if (count === 1) return [{ type: 'tool-call-delta', id: 'edit', name: 'write_file', argumentsDelta: JSON.stringify({ path: 'source.js', content: 'after' }) }, { type: 'end' }]
      if (count === 2) return [{ type: 'tool-call-delta', id: 'check', name: 'run_command', argumentsDelta: JSON.stringify({ command: 'node --test check.test.cjs 2>&1 | tail -5' }) }, { type: 'end' }]
      return undefined
    })
    const agent = new Agent(f.provider, { model: 'fake', workspaceRoot: root, limits: { maxIterations: 5 }, approveToolCall: async () => true })
    await agent.chat('Change the source')
    // The next execution request carries the gate feedback.
    const prompts = f.requests.flatMap(request => request.messages).filter(message => message.role === 'user').map(message => message.content).join('\n')
    expect(prompts).toContain('without pipes')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

describe('runtime-run project checks', () => {
  const setup = (check: string) => {
    const root = mkdtempSync(join(tmpdir(), 'auto-check-'))
    writeFileSync(join(root, 'check.test.cjs'), `require('node:test')('source', () => require('node:assert/strict').equal(require('node:fs').readFileSync('source.js','utf8'), '${check}'))`)
    const f = fixture((stage, count) => {
      if (stage === 'preparation') return reply(JSON.stringify({ ...preparation, taskKind: 'implementation' }))
      if (stage !== 'execution') return undefined
      if (count === 1) return [{ type: 'tool-call-delta', id: 'edit', name: 'write_file', argumentsDelta: JSON.stringify({ path: 'source.js', content: 'after' }) }, { type: 'end' }]
      return reply(`done ${count}`)
    })
    return { root, f }
  }

  it('runs the project check itself and completes the held-back answer without asking the model again', async () => {
    const { root, f } = setup('after')
    const events: AgentEvent[] = []
    try {
      const agent = new Agent(f.provider, { model: 'fake', workspaceRoot: root, limits: { maxIterations: 8 }, approveToolCall: async () => true,
        checkCommand: () => 'node --test check.test.cjs', onEvent: e => events.push(e) })
      expect(await agent.chat('Change the source')).toMatchObject({ finalState: 'done', content: 'done 2' })
      // Edit, answer, then Verify: the check itself costs no model request.
      expect(f.counts.execution).toBe(2)
      expect(f.counts.verify).toBe(1)
      // The feedback prepared for a failing check must not reach the gate once the check passed.
      const verify = f.requests.find(request => phase(request) === 'verify')!
      expect(verify.messages.at(-1)!.content).toContain('"feedback":[]')
      const calls = agent.getHistory().flatMap(m => m.role === 'assistant' ? m.toolCalls ?? [] : [])
      expect(calls.map(c => c.arguments.command).filter(Boolean)).toEqual(['node --test check.test.cjs'])
      expect(events.some(e => e.type === 'progress' && e.message.includes('node --test check.test.cjs'))).toBe(true)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('hands a failing project check back to the model once per workspace revision', async () => {
    const { root, f } = setup('never')
    try {
      const agent = new Agent(f.provider, { model: 'fake', workspaceRoot: root, limits: { maxIterations: 6 }, approveToolCall: async () => true,
        checkCommand: () => 'node --test check.test.cjs' })
      expect(await agent.chat('Change the source')).toMatchObject({ finalState: 'stopped' })
      const history = agent.getHistory()
      const checks = history.flatMap(m => m.role === 'assistant' ? m.toolCalls ?? [] : []).filter(c => c.name === 'run_command')
      expect(checks).toHaveLength(1)
      const result = history.find(m => m.role === 'tool' && m.toolCallId === checks[0].id)
      expect(result?.toolSuccess).toBe(false)
      expect(f.counts.verify ?? 0).toBe(0)
      // The model was asked again after seeing the failure.
      expect(f.counts.execution).toBeGreaterThanOrEqual(3)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('keeps asking the model for checks when no project check is known', async () => {
    const { root, f } = setup('after')
    try {
      const agent = new Agent(f.provider, { model: 'fake', workspaceRoot: root, limits: { maxIterations: 5 }, approveToolCall: async () => true, checkCommand: () => undefined })
      expect(await agent.chat('Change the source')).toMatchObject({ finalState: 'stopped' })
      expect(agent.getHistory().flatMap(m => m.role === 'assistant' ? m.toolCalls ?? [] : []).filter(c => c.name === 'run_command')).toHaveLength(0)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})
