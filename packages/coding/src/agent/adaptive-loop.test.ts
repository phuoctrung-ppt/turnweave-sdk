import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Agent } from './core.js'
import type { ModelRequest, ProviderAdapter } from '../contracts/model.js'
import type { AgentEvent } from './events.js'
import { ProviderError } from '../contracts/model.js'

describe('adaptive completion at runtime', () => {
  it.each(['conversation', 'answer'])('publishes a %s without Verify or Review requests', async taskKind => {
    const phases: string[] = []
    const events: AgentEvent[] = []
    const provider: ProviderAdapter = { async *stream(request) {
      const prompt = [...request.messages].reverse().find(m => m.role === 'user' && m.content.startsWith('[Loop phase:'))!.content
      const phase = /^\[Loop phase: (\w+)\]/.exec(prompt)![1]
      phases.push(phase)
      yield { type: 'text-delta', text: phase === 'preparation' ? JSON.stringify({
        goal: 'Reply to the user', taskKind, criteria: [], steps: [], verificationStrategy: 'none',
      }) : 'Hello!' }
      yield { type: 'end' }
    } }
    const agent = new Agent(provider, { model: 'fake', initialTools: [], limits: { maxIterations: 3 }, onEvent: event => events.push(event) })
    expect(await agent.chat('how are you today?')).toMatchObject({ content: 'Hello!', finalState: 'done', iterations: 2 })
    expect(phases).toEqual(['preparation', 'execution'])
    expect(events.filter(event => event.type === 'text-delta')).toEqual([{ type: 'text-delta', text: 'Hello!' }])
  })

  it('reconsiders new evidence at completion and publishes only the replacement', async () => {
    let pendingReport = ''
    let delivered = false
    let execution = 0
    const published: string[] = []
    const provider: ProviderAdapter = { async *stream(request) {
      const prompt = [...request.messages].reverse().find(m => m.role === 'user' && m.content.startsWith('[Loop phase:'))!.content
      const preparation = prompt.startsWith('[Loop phase: preparation]')
      yield { type: 'text-delta', text: preparation ? JSON.stringify({ goal: 'Answer the user', taskKind: 'answer', criteria: [], steps: [], verificationStrategy: 'none' }) : ++execution === 1 ? 'Old answer' : 'Updated answer' }
      yield { type: 'end' }
    } }
    const agent = new Agent(provider, { model: 'fake', initialTools: [], limits: { maxIterations: 4 },
      takePendingContext: () => { const report = pendingReport; pendingReport = ''; return report },
      onEvent: event => {
        if (event.type === 'loop-phase' && event.phase === 'completing' && !delivered) {
          delivered = true
          pendingReport = 'New evidence changes the answer'
        }
        if (event.type === 'text-delta') published.push(event.text)
      },
    })
    expect(await agent.chat('Answer the user')).toMatchObject({ content: 'Updated answer', finalState: 'done', iterations: 3 })
    expect(published).toEqual(['Updated answer'])
  })

  it.each(['analysis', 'answer', 'conversation'])('verifies observations in the workspace scope when %s uses tools', async taskKind => {
    const root = mkdtempSync(join(tmpdir(), 'adaptive-analysis-'))
    const phases: string[] = []
    let execution = 0
    const provider: ProviderAdapter = { async *stream(request: ModelRequest) {
      const prompt = [...request.messages].reverse().find(m => m.role === 'user' && m.content.startsWith('[Loop phase:'))!.content
      const phase = /^\[Loop phase: (\w+)\]/.exec(prompt)![1]
      const data = JSON.parse(prompt.split('\n[Phase data]\n')[1])
      phases.push(phase)
      if (phase === 'preparation') yield { type: 'text-delta', text: JSON.stringify({ goal: 'Inspect input', taskKind, criteria: taskKind === 'analysis' ? [{ id: 'c', text: 'Report observed input' }] : [], steps: taskKind === 'analysis' ? [{ id: 's', text: 'Read input' }] : [], verificationStrategy: 'observations' }) }
      else if (phase === 'execution' && execution++ === 0) yield { type: 'tool-call-delta', id: 'read', name: 'probe', argumentsDelta: '{}' }
      else if (phase === 'verify') {
        expect(data.verificationMode).toBe('evidence')
        expect(data.observations).toEqual([{ id: 'E1', call: 'read', tool: 'probe' }])
        if (taskKind !== 'analysis') expect(data.contract.criteria).toEqual([{ id: 'goal', text: 'Inspect input' }])
        yield { type: 'text-delta', text: JSON.stringify({ passed: true, criterionIds: taskKind === 'analysis' ? ['c'] : ['goal'], evidenceIds: ['read'], issues: [] }) }
      } else yield { type: 'text-delta', text: 'Observed input' }
      yield { type: 'end' }
    } }
    try {
      const agent = new Agent(provider, { model: 'fake', workspaceRoot: root, limits: { maxIterations: 5 }, initialTools: [{ name: 'probe', description: 'Observe input', effect: 'read', inputSchema: { type: 'object' }, async execute() { return { ok: true, output: 'input' } } }] })
      expect(await agent.chat('Inspect input')).toMatchObject({ content: 'Observed input', finalState: 'done', iterations: 4 })
      expect(phases).toEqual(['preparation', 'execution', 'execution', 'verify'])
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it.each(['pass', 'reject', 'abort', 'retry'])('preserves implementation Verify and Review gates when Review will %s', async outcome => {
    const root = mkdtempSync(join(tmpdir(), 'adaptive-implementation-'))
    writeFileSync(join(root, 'check.test.cjs'), "require('node:test')('check', () => {})")
    const abort = new AbortController()
    const published: string[] = []
    const phases: string[] = []
    let execution = 0
    let reviews = 0
    const provider: ProviderAdapter = { async *stream(request) {
      const prompt = [...request.messages].reverse().find(m => m.role === 'user' && m.content.startsWith('[Loop phase:'))!.content
      const phase = /^\[Loop phase: (\w+)\]/.exec(prompt)![1]
      phases.push(phase)
      if (phase === 'preparation') yield { type: 'text-delta', text: JSON.stringify({ goal: 'Implement task', taskKind: 'implementation', criteria: [{ id: 'c', text: 'Meet the task' }], steps: [{ id: 's', text: 'Implement and check' }], verificationStrategy: 'tests' }) }
      else if (phase === 'execution' && execution++ === 0) yield { type: 'tool-call-delta', id: 'check', name: 'run_command', argumentsDelta: JSON.stringify({ command: 'node --test check.test.cjs' }) }
      else if (phase === 'verify') yield { type: 'text-delta', text: JSON.stringify({ passed: true, criterionIds: ['c'], evidenceIds: ['check'], issues: [] }) }
      else if (phase === 'review') {
        expect(published).toEqual([])
        reviews++
        if (reviews === 1 && outcome === 'abort') abort.abort()
        if (reviews === 1 && outcome === 'retry') throw new ProviderError('unavailable', 'retry review', true)
        const rejected = reviews === 1 && outcome === 'reject'
        yield { type: 'text-delta', text: JSON.stringify({ passed: !rejected, issues: rejected ? ['Missing detail'] : [] }) }
      } else yield { type: 'text-delta', text: execution > 2 ? 'Complete answer' : 'Candidate answer' }
      yield { type: 'end' }
    } }
    // No file changes here, so the default `auto` mode would skip Review; force it to test the gate.
    const options = { model: 'fake', review: 'always' as const, approveToolCall: async () => true, workspaceRoot: root, limits: { maxIterations: 10 }, onEvent: (event: AgentEvent) => { if (event.type === 'text-delta') published.push(event.text) } }
    try {
      const agent = new Agent(provider, options)
      if (outcome === 'retry') {
        await expect(agent.chat('Implement task')).rejects.toThrow('retry review')
        const restored = new Agent(provider, options)
        restored.restoreHistory(agent.getHistory().slice(1))
        restored.restoreLoopSnapshot(JSON.parse(JSON.stringify(agent.getLoopSnapshot())))
        expect(await restored.retryLastResponse()).toMatchObject({ content: 'Candidate answer', finalState: 'done', iterations: 7 })
        expect(phases).toEqual(['preparation', 'execution', 'execution', 'verify', 'review', 'verify', 'review'])
      } else {
        const result = await agent.chat('Implement task', abort.signal)
        if (outcome === 'abort') {
          expect(result).toMatchObject({ finalState: 'stopped', stopReason: 'aborted', content: '' })
          expect(published).toEqual([])
        } else {
          expect(result).toMatchObject({ finalState: 'done', content: outcome === 'reject' ? 'Complete answer' : 'Candidate answer' })
          expect(phases).toEqual(outcome === 'reject'
            ? ['preparation', 'execution', 'execution', 'verify', 'review', 'execution', 'verify', 'review']
            : ['preparation', 'execution', 'execution', 'verify', 'review'])
          expect(published).toEqual([result.content])
        }
      }
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})

describe('review mode', () => {
  it.each([['README.md', false], ['src.js', true]] as const)('writing %s reviews: %s', async (file, reviewed) => {
    const root = mkdtempSync(join(tmpdir(), 'review-mode-'))
    writeFileSync(join(root, 'check.test.cjs'), "require('node:test')('check', () => {})")
    const phases: string[] = []
    let execution = 0
    const provider: ProviderAdapter = { async *stream(request) {
      const prompt = [...request.messages].reverse().find(m => m.role === 'user' && m.content.startsWith('[Loop phase:'))!.content
      const phase = /^\[Loop phase: (\w+)\]/.exec(prompt)![1]
      phases.push(phase)
      if (phase === 'preparation') yield { type: 'text-delta', text: JSON.stringify({ goal: 'Edit', taskKind: 'implementation', criteria: [{ id: 'c', text: 'Edited' }], steps: [{ id: 's', text: 'Edit and check' }], verificationStrategy: 'tests' }) }
      else if (phase === 'execution') {
        const step = execution++
        if (step === 0) yield { type: 'tool-call-delta', id: 'write', name: 'write_file', argumentsDelta: JSON.stringify({ path: file, content: 'x\n' }) }
        else if (step === 1) yield { type: 'tool-call-delta', id: 'check', name: 'run_command', argumentsDelta: JSON.stringify({ command: 'node --test check.test.cjs' }) }
        else yield { type: 'text-delta', text: 'Edited' }
      } else if (phase === 'verify') yield { type: 'text-delta', text: JSON.stringify({ passed: true, criterionIds: ['c'], evidenceIds: ['check'], issues: [] }) }
      else yield { type: 'text-delta', text: JSON.stringify({ passed: true, issues: [] }) }
      yield { type: 'end' }
    } }
    try {
      const agent = new Agent(provider, { model: 'fake', approveToolCall: async () => true, workspaceRoot: root, limits: { maxIterations: 10 } })
      expect(await agent.chat('Edit')).toMatchObject({ finalState: 'done', content: 'Edited' })
      expect(phases.includes('review')).toBe(reviewed)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})

it('completes a documentation-only change without a check run or review', async () => {
  const root = mkdtempSync(join(tmpdir(), 'docs-only-'))
  const phases: string[] = []
  let execution = 0
  const provider: ProviderAdapter = { async *stream(request) {
    const prompt = [...request.messages].reverse().find(m => m.role === 'user' && m.content.startsWith('[Loop phase:'))!.content
    const phase = /^\[Loop phase: (\w+)\]/.exec(prompt)![1]
    phases.push(phase)
    if (phase === 'preparation') yield { type: 'text-delta', text: JSON.stringify({ goal: 'Document', taskKind: 'implementation', criteria: [{ id: 'c', text: 'Documented' }], steps: [{ id: 's', text: 'Write docs' }], verificationStrategy: 'read back' }) }
    else if (phase === 'execution') yield execution++ === 0
      ? { type: 'tool-call-delta', id: 'write', name: 'write_file', argumentsDelta: JSON.stringify({ path: 'README.md', content: '# Docs\n' }) }
      : { type: 'text-delta', text: 'Documented' }
    else if (phase === 'verify') yield { type: 'text-delta', text: JSON.stringify({ passed: true, criterionIds: ['c'], evidenceIds: ['write'], issues: [] }) }
    else yield { type: 'text-delta', text: JSON.stringify({ passed: true, issues: [] }) }
    yield { type: 'end' }
  } }
  try {
    const agent = new Agent(provider, { model: 'fake', approveToolCall: async () => true, workspaceRoot: root, limits: { maxIterations: 10 } })
    expect(await agent.chat('Document it')).toMatchObject({ finalState: 'done', content: 'Documented' })
    expect(phases).toEqual(['preparation', 'execution', 'execution', 'verify'])
  } finally { rmSync(root, { recursive: true, force: true }) }
})
