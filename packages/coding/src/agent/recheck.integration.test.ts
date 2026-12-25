import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, it, expect } from 'vitest'
import { Agent } from './core.js'
import type { ModelEvent, ModelRequest, ProviderAdapter } from '../contracts/model.js'
import { RECHECK_ID } from './active-turn.js'

const preparation = { goal: 'Fix the source', taskKind: 'implementation', criteria: [{ id: 'c1', text: 'Check passes' }], steps: [{ id: 's1', text: 'Edit' }], verificationStrategy: 'Run the check' }
const reply = (text: string): ModelEvent[] => [{ type: 'text-delta', text }, { type: 'end' }]
const call = (id: string, name: string, args: object): ModelEvent[] => [{ type: 'tool-call-delta', id, name, argumentsDelta: JSON.stringify(args) }, { type: 'end' }]
const CHECK = 'node --test check.test.cjs'
const phase = (request: ModelRequest) => /^\[Loop phase: (\w+)\]/.exec([...request.messages].reverse().find(m => m.role === 'user' && m.content.startsWith('[Loop phase:'))?.content ?? '')?.[1] ?? 'execution'

/** `script(round, lastToolId)` decides each execution reply; round counts execution requests. */
function setup(script: (round: number, lastToolId: string | undefined) => ModelEvent[]) {
  const root = mkdtempSync(join(tmpdir(), 'recheck-'))
  writeFileSync(join(root, 'source.js'), 'wrong')
  writeFileSync(join(root, 'check.test.cjs'), `require('node:test')('fixed', () => require('node:assert/strict').ok(require('node:fs').existsSync('ok.txt')))`)
  const requests: ModelRequest[] = []
  let round = 0
  const provider: ProviderAdapter = { async *stream(request) {
    requests.push(structuredClone(request))
    const stage = phase(request)
    let events: ModelEvent[]
    if (stage === 'preparation') events = reply(JSON.stringify(preparation))
    else if (stage === 'execution') {
      const last = [...request.messages].reverse().find(m => m.role === 'tool')
      events = script(++round, last?.role === 'tool' ? last.toolCallId : undefined)
    } else {
      const data = JSON.parse([...request.messages].reverse().find(m => m.role === 'user' && m.content.startsWith('[Loop phase:'))!.content.split('\n[Phase data]\n')[1])
      events = reply(JSON.stringify(stage === 'verify' ? { passed: true, criterionIds: ['c1'], evidenceIds: [...data.checks, ...data.observations].map((e: { id: string }) => e.id), issues: [] } : { passed: true, issues: [] }))
    }
    for (const event of events) yield event
  } }
  const approvals: string[] = []
  const make = (recheckAfterEdit?: () => boolean, extra: Record<string, unknown> = {}) => new Agent(provider, { model: 'fake', workspaceRoot: root, approveToolCall: async c => { approvals.push(c.id); return true }, recheckAfterEdit, checkCommand: () => undefined, permissions: { autoApprove: 'edits', allow: ['run_command'] }, ...extra })
  const rechecks = (agent: Agent) => agent.getHistory().flatMap(m => m.role === 'assistant' ? m.toolCalls ?? [] : []).filter(c => c.id.startsWith(RECHECK_ID))
  return { root, requests, approvals, make, rechecks, rounds: () => round }
}
const edit = (round: number) => call(`edit-${round}`, 'write_file', { path: `try-${round}.txt`, content: 'still wrong' })
const fix = (id: string) => call(id, 'write_file', { path: 'ok.txt', content: 'good' })
const runCheck = (round: number) => call(`check-${round}`, 'run_command', { command: CHECK })

describe('recheck after edit', () => {
  it('puts the result in the next request, one model request fewer than without it', async () => {
    const script = (round: number, last: string | undefined) => {
      if (round === 1) return runCheck(round)
      // The check is asked for only when its result is not already in the conversation.
      if (last?.startsWith(RECHECK_ID)) return round > 3 ? reply('fixed') : fix(`fix-${round}`)
      if (round === 2) return edit(round)
      if (round === 3) return runCheck(round)
      return fix(`fix-${round}`)
    }
    const on = setup(script), off = setup(script)
    try {
      const withOption = on.make(() => true)
      const without = off.make()
      await withOption.chat('Fix it'); await without.chat('Fix it')
      const second = on.requests.filter(r => phase(r) === 'execution')[2]
      const toolResult = second.messages.filter(m => m.role === 'tool').at(-1)
      expect(toolResult).toMatchObject({ toolCallId: expect.stringMatching(/^recheck-/) })
      expect(on.rechecks(withOption).length).toBeGreaterThan(0)
      expect(off.rechecks(without)).toHaveLength(0)
      expect(on.requests.length).toBeLessThan(off.requests.length)
    } finally { rmSync(on.root, { recursive: true, force: true }); rmSync(off.root, { recursive: true, force: true }) }
  })

  it('announces a recheck with its own progress text', async () => {
    const t = setup((round) => round === 1 ? runCheck(1) : round === 2 ? edit(2) : reply('stop'))
    try {
      const messages: string[] = []
      const agent = t.make(() => true, { limits: { maxIterations: 6 }, onEvent: (e: { type: string; message?: string }) => { if (e.type === 'progress') messages.push(e.message ?? '') } })
      await agent.chat('Fix it')
      expect(messages).toContain(`Re-running the failed check: ${CHECK}`)
      expect(messages.some(m => m.startsWith('Running project checks'))).toBe(false)
    } finally { rmSync(t.root, { recursive: true, force: true }) }
  })

  it('runs once per edit', async () => {
    const t = setup((round) => round === 1 ? runCheck(1) : round === 2 ? edit(2) : round === 3 ? call('read', 'read_file', { path: 'source.js' }) : reply('stop'))
    try {
      const agent = t.make(() => true, { limits: { maxIterations: 6 } })
      await agent.chat('Fix it')
      expect(t.rechecks(agent)).toHaveLength(1)
    } finally { rmSync(t.root, { recursive: true, force: true }) }
  })

  it('stops once the check passes', async () => {
    const t = setup((round) => round === 1 ? runCheck(1) : round === 2 ? fix('fix') : round === 3 ? edit(3) : reply('done'))
    try {
      const agent = t.make(() => true, { limits: { maxIterations: 8 } })
      await agent.chat('Fix it')
      expect(t.rechecks(agent)).toHaveLength(1)
      const result = agent.getHistory().find(m => m.role === 'tool' && m.toolCallId.startsWith(RECHECK_ID))
      expect(result?.toolSuccess).toBe(true)
    } finally { rmSync(t.root, { recursive: true, force: true }) }
  })

  it('skips a check that needs approval', async () => {
    const t = setup((round) => round === 1 ? runCheck(1) : round === 2 ? edit(2) : reply('stop'))
    try {
      // Policy asks for run_command without an allow rule, so the runtime must not run it unattended.
      const agent = t.make(() => true, { limits: { maxIterations: 5 }, permissions: { autoApprove: 'edits' } })
      await agent.chat('Fix it')
      expect(t.rechecks(agent)).toHaveLength(0)
      expect(t.approvals.filter(id => id.startsWith(RECHECK_ID))).toEqual([])
    } finally { rmSync(t.root, { recursive: true, force: true }) }
  })

  it('does not repeat a check the model ran after its edit', async () => {
    const t = setup((round) => round === 1 ? runCheck(1) : round === 2 ? [...edit(2).slice(0, -1), ...runCheck(2)] : reply('stop'))
    try {
      const agent = t.make(() => true, { limits: { maxIterations: 6 } })
      await agent.chat('Fix it')
      expect(t.rechecks(agent)).toHaveLength(0)
    } finally { rmSync(t.root, { recursive: true, force: true }) }
  })

  it('does not stop a long fix loop', async () => {
    const t = setup((round, last) => {
      if (round === 1) return runCheck(1)
      if (round <= 9) return edit(round)
      if (round === 10) return fix('fix')
      return reply('done')
    })
    try {
      const agent = t.make(() => true)
      const result = await agent.chat('Fix it')
      expect(result.finalState).toBe('done')
      expect(t.rechecks(agent).length).toBeGreaterThanOrEqual(8)
    } finally { rmSync(t.root, { recursive: true, force: true }) }
  })
})
