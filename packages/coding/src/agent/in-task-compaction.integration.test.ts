import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Agent } from './core.js'
import { compactInTask } from './in-task-compaction.js'
import { ProviderError, type ModelEvent, type ModelMessage, type ModelRequest, type ProviderAdapter } from '../contracts/model.js'
import type { AgentEvent } from './events.js'

vi.mock('./in-task-compaction.js', { spy: true })

// 16k window: budget 15k tokens, compaction at 12k, target 6k.
const WINDOW = 16_000
const preparation = { goal: 'Survey the data', taskKind: 'analysis', criteria: [{ id: 'c1', text: 'Report the totals' }], steps: [{ id: 's1', text: 'Peek at every record batch' }], verificationStrategy: 'Compare with observations' }
const reply = (text: string): ModelEvent[] => [{ type: 'text-delta', text }, { type: 'end' }]
const toolCall = (id: string, name: string, args: object): ModelEvent[] => [{ type: 'tool-call-delta', id, name, argumentsDelta: JSON.stringify(args) }, { type: 'end' }]
const stageOf = (request: ModelRequest) =>
  /^\[Loop phase: (\w+)\]/.exec([...request.messages].reverse().find(m => m.role === 'user' && m.content.startsWith('[Loop phase:'))?.content ?? '')?.[1] ?? 'execution'

/** A model that calls `tool` with growing arguments `calls` times, then answers. */
function scripted(calls: number, args: (n: number) => object, tool: string, answer = 'totals') {
  const requests: ModelRequest[] = []
  let n = 0
  const provider: ProviderAdapter = { async *stream(request) {
    requests.push(structuredClone(request))
    const stage = stageOf(request)
    // Per-request trimming may drop the phase prompt; then the stage defaults to execution.
    const prompt = [...request.messages].reverse().find(m => m.role === 'user' && m.content.startsWith('[Loop phase:'))?.content ?? ''
    const data = JSON.parse(prompt.split('\n[Phase data]\n')[1] ?? '{"checks":[],"observations":[]}')
    const events = stage === 'preparation' ? reply(JSON.stringify(preparation))
      : stage === 'verify' ? reply(JSON.stringify({ passed: true, criterionIds: ['c1'], evidenceIds: [...data.checks, ...data.observations].map((e: { id: string }) => e.id), issues: [] }))
        : stage === 'review' ? reply(JSON.stringify({ passed: true, issues: [] }))
          : n < calls ? toolCall(`call-${n}`, tool, args(n++)) : reply(answer)
    for (const event of events) yield event
  } }
  return { provider, requests }
}

const roots: string[] = []
afterEach(() => { vi.mocked(compactInTask).mockReset(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

/**
 * Each tool call writes a note, as implementation work changes the workspace: earlier
 * observations then belong to older revisions and are not pinned as current evidence.
 * Notes are documentation, so completion needs Verify but no check run.
 */
function agentWith(provider: ProviderAdapter, output: (input: Record<string, unknown>) => string, extra: Partial<ConstructorParameters<typeof Agent>[1]> = {}) {
  const events: AgentEvent[] = []
  const root = mkdtempSync(join(tmpdir(), 'compaction-')); roots.push(root)
  mkdirSync(join(root, 'notes'))
  const agent = new Agent(provider, { model: 'fake', initialTools: [], workspaceRoot: root, contextWindow: WINDOW, limits: { maxIterations: 80, maxToolCalls: 80 },
    approveToolCall: async () => true, onEvent: event => events.push(event), ...extra })
  for (const name of ['peek', 'save']) agent.registerTool({ name, description: name, effect: 'write', mutation: 'workspace', inputSchema: { type: 'object' },
    async execute(input) {
      const args = input as Record<string, unknown>
      writeFileSync(join(root, 'notes', `${name}-${String(args.batch)}.md`), String(args.content ?? args.batch))
      return { ok: true, output: output(args) }
    } })
  const compactions = () => events.filter((e): e is Extract<AgentEvent, { type: 'progress' }> => e.type === 'progress' && e.message.startsWith('Context compacted'))
  return { agent, events, compactions }
}

describe('in-task compaction', () => {
  it('compacts once and then only appends', async () => {
    const { provider, requests } = scripted(24, n => ({ batch: n }), 'peek')
    const { agent, compactions } = agentWith(provider, () => 'p'.repeat(2_000))
    expect(await agent.chat('Survey the data')).toMatchObject({ finalState: 'done' })
    expect(compactions()).toHaveLength(1)
    const execution = requests.filter(r => stageOf(r) === 'execution')
    const first = execution.findIndex(r => r.messages.some(m => /^\[(Output removed at compaction|Context compacted by the runtime)/.test(m.content)))
    expect(first).toBeGreaterThan(0)
    for (let i = first + 1; i < execution.length; i++) {
      const before = execution[i - 1].messages.map(m => JSON.stringify(m))
      const after = execution[i].messages.map(m => JSON.stringify(m))
      // Each later request starts with the previous one, except its trailing runtime hint.
      expect(after.slice(0, before.length - 1)).toEqual(before.slice(0, before.length - 1))
    }
  })

  it('does not compact again before four new exchanges', async () => {
    // One output alone is larger than the target, so a compaction cannot get under the threshold.
    const { provider } = scripted(16, n => ({ batch: n }), 'peek')
    const { agent, events, compactions } = agentWith(provider, input => 'p'.repeat(input.batch === 3 ? 44_000 : 1_500))
    await agent.chat('Survey the data')
    expect(compactions().length).toBeGreaterThanOrEqual(2)
    const toolCallsBefore = compactions().map(event => events.slice(0, events.indexOf(event)).filter(e => e.type === 'tool-call').length)
    for (let i = 1; i < toolCallsBefore.length; i++) expect(toolCallsBefore[i] - toolCallsBefore[i - 1]).toBeGreaterThanOrEqual(4)
  })

  it('does not compact outside Execute', async () => {
    // The candidate answer itself pushes the history over the threshold; Verify and Review must not compact.
    const { provider, requests } = scripted(2, n => ({ batch: n }), 'peek', Array.from({ length: 2_400 }, (_, i) => `row ${i}: total ${i * 7919 % 10007}`).join('\n'))
    const { agent, compactions } = agentWith(provider, () => 'p'.repeat(1_000))
    await agent.chat('Survey the data')
    expect(requests.some(r => stageOf(r) === 'verify')).toBe(true)
    expect(compactions()).toHaveLength(0)
  })

  it('summarizes with the plan and checkpoints the compacted body', async () => {
    let saved: readonly ModelMessage[] = []
    const { provider } = scripted(20, n => ({ batch: n, content: 'c'.repeat(2_400) }), 'save')
    const { agent, compactions } = agentWith(provider, () => 'saved', { checkpoint: async (_snapshot, messages) => { saved = messages } })
    expect(await agent.chat('Survey the data')).toMatchObject({ finalState: 'done' })
    expect(compactions().length).toBeGreaterThanOrEqual(1)
    const summary = saved.find(m => m.content.startsWith('[Context compacted by the runtime'))
    // The Execute prompt points at the preparation reply, so that reply must survive.
    expect(saved.some(m => m.role === 'assistant' && m.content === JSON.stringify(preparation))).toBe(true)
    expect(summary?.content).toContain('Plan steps:')
    expect(summary?.content).toContain('Peek at every record batch')
    expect(saved.length).toBeLessThan(2 * 20)
  })

  /** Runs until the model has been asked `failAt` times after the first compaction, then restores in a new agent. */
  async function interrupted(edit: (snapshot: NonNullable<ReturnType<Agent['getLoopSnapshot']>>) => void = () => {}) {
    const { provider } = scripted(16, n => ({ batch: n }), 'peek')
    let failing = false
    const flaky: ProviderAdapter = { async *stream(request, signal) {
      if (failing && first.compactions().length) throw new ProviderError('unavailable', 'offline', true)
      yield* provider.stream(request, signal)
    } }
    const output = (input: Record<string, unknown>) => 'p'.repeat(input.batch === 3 ? 44_000 : 1_500)
    const first = agentWith(flaky, output)
    failing = true
    await expect(first.agent.chat('Survey the data')).rejects.toThrow('offline')
    expect(first.compactions()).toHaveLength(1)
    const snapshot = JSON.parse(JSON.stringify(first.agent.getLoopSnapshot()))
    edit(snapshot)
    const second = agentWith(provider, output)
    second.agent.restoreHistory(first.agent.getHistory().slice(1))
    second.agent.restoreLoopSnapshot(snapshot)
    await second.agent.retryLastResponse()
    expect(second.compactions().length).toBeGreaterThanOrEqual(1)
    const at = second.events.indexOf(second.compactions()[0])
    return second.events.slice(0, at).filter(e => e.type === 'tool-call').length
  }

  it('still waits four exchanges after a resume', async () => {
    expect(await interrupted()).toBeGreaterThanOrEqual(4)
  })

  it('does not wait on a count from a longer history than the restored one', async () => {
    expect(await interrupted(snapshot => { snapshot.compactedAtUnits = 1_000 })).toBeLessThan(8)
  })

  /** Units in history at each attempt over the threshold that could not shrink it, counted at call time. */
  async function recordFailedAttempts(): Promise<number[]> {
    const real = await vi.importActual<typeof import('./in-task-compaction.js')>('./in-task-compaction.js')
    const attempts: number[] = []
    vi.mocked(compactInTask).mockImplementation(input => {
      const outcome = real.compactInTask(input)
      if (!outcome && real.needsCompaction(input.history, input.tools, input.budgetTokens)) attempts.push(real.countUnits(input.history))
      return outcome
    })
    return attempts
  }

  it('does not retry a compaction that cannot help on every request', async () => {
    const { provider } = scripted(20, n => ({ batch: n }), 'look')
    const { agent, compactions } = agentWith(provider, () => '')
    agent.registerTool({ name: 'look', description: 'look', effect: 'read', inputSchema: { type: 'object' }, async execute() { return { ok: true, output: 'p'.repeat(4_000) } } })
    const attempts = await recordFailedAttempts()
    await agent.chat('Survey the data')
    expect(compactions()).toHaveLength(0)
    expect(attempts.length).toBeGreaterThanOrEqual(2)
    for (let i = 1; i < attempts.length; i++) expect(attempts[i] - attempts[i - 1]).toBeGreaterThanOrEqual(4)
  })

  it('tries again at once when a change frees old evidence', async () => {
    // Reads pin everything; the note saved at call 12 starts a new revision.
    const requests = scripted(16, n => ({ batch: n }), 'look')
    const provider: ProviderAdapter = { async *stream(request, signal) {
      for await (const event of requests.provider.stream(request, signal))
        yield event.type === 'tool-call-delta' && event.id === 'call-12' ? { ...event, name: 'save' } : event
    } }
    const { agent, events, compactions } = agentWith(provider, () => 'saved')
    agent.registerTool({ name: 'look', description: 'look', effect: 'read', inputSchema: { type: 'object' }, async execute() { return { ok: true, output: 'p'.repeat(4_000) } } })
    const attempts = await recordFailedAttempts()
    await agent.chat('Survey the data')
    expect(attempts.length).toBeGreaterThanOrEqual(1)
    expect(compactions().length).toBeGreaterThanOrEqual(1)
    expect(events.slice(0, events.indexOf(compactions()[0])).filter(e => e.type === 'tool-call')).toHaveLength(13)
  })
})
