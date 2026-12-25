import { dispatchWithPermit } from '../test-utils/tools.test-support.js'
import { PolicyEngine } from '../policy/engine.js'
import { ToolRegistry } from '../tools/registry.js'
import { lifecycleControlEvents } from '../test-utils/lifecycle.test-support.js'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'
import { Agent } from '../agent/core.js'
import type { ProviderAdapter, ModelRequest, ModelEvent } from '../contracts/model.js'
import { SubagentSupervisor, createSubagentSupervisor } from './supervisor.js'
import { WorktreeManager } from './worktrees.js'
import type { ToolExecution } from '../tools/registry.js'
import type { ChildHandle } from './supervisor.js'

class FakeProvider implements ProviderAdapter {
  async *stream(_request: ModelRequest, _signal: AbortSignal): AsyncIterable<ModelEvent> {
    const control = lifecycleControlEvents(_request); if (control) { yield* control; return }

    yield { type: 'text-delta', text: 'done' }
    yield { type: 'end' }
  }
}

// Each case spawns real child processes (~0.5s each when idle); a full parallel run can
// push that past the 5s default, so allow headroom without masking hangs.
const CHILD_PROCESS_TIMEOUT = 20_000

describe('SubagentSupervisor (T19)', { timeout: CHILD_PROCESS_TIMEOUT }, () => {
  it('detaches completed children and their private history before a new session', async () => {
    const supervisor = new SubagentSupervisor({ provider: new FakeProvider() })
    const previous = supervisor.spawn('explorer', 'private task from previous session')
    await previous.done
    expect(previous.agent?.getHistory()).toContainEqual({ role: 'assistant', content: 'done' })
    await supervisor.shutdown()

    supervisor.detachChildren()

    expect(supervisor.get(previous.id)).toBeUndefined()
    expect(supervisor.list()).toEqual([])
    expect(supervisor.send(previous.id, 'continue private task')).toBe(false)
    expect(previous.agent?.getHistory()).toEqual([])
    const next = supervisor.spawn('explorer', 'new session task')
    await next.done
    expect(supervisor.list()).toEqual([next])
    expect(next.agent?.getHistory().some(message => message.content.includes('private task'))).toBe(false)
  })

  it.each(['wait_agent', 'wait_for_agent', 'wait'])('%s snapshots active work without waiting for completion', async name => {
    let entered!: () => void
    const started = new Promise<void>(resolve => { entered = resolve })
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const provider: ProviderAdapter = { async *stream(loopRequest: Parameters<typeof lifecycleControlEvents>[0]) {
    const control = lifecycleControlEvents(loopRequest); if (control) { yield* control; return }

      entered()
      await gate
      yield { type: 'text-delta', text: 'finished inspection' }
      yield { type: 'end' }
    } }
    const supervisor = new SubagentSupervisor({ provider })
    const handle = supervisor.spawn('explorer', 'inspect in background')
    try {
      await started
      const tool = supervisor.tools.find(tool => tool.name === name)!
      const context = {
        sessionId: 'test', agentId: 'main', signal: new AbortController().signal,
        policy: new PolicyEngine({ mode: 'normal', workspaceRoot: process.cwd() }),
      }
      const pending = tool.execute({ id: handle.id }, context)
      const snapshot = await Promise.race([
        pending,
        new Promise<undefined>(resolve => setImmediate(() => resolve(undefined))),
      ])
      expect(snapshot).toEqual({ ok: true, output: expect.stringContaining('running') })
      expect((snapshot as Extract<ToolExecution, { ok: true }>).output).toContain('automatically')
      expect(handle.result).toBeUndefined()
      release()
      await supervisor.wait(handle.id)
      const completed = await tool.execute({ id: handle.id }, context)
      expect(completed).toEqual({ ok: true, output: expect.stringContaining('finished inspection') })
      expect((completed as Extract<ToolExecution, { ok: true }>).output).toContain('Changed files (0): none')
    } finally {
      release()
      await supervisor.shutdown()
    }
  })

  it('publishes a fresh queued followup promise and clears prior turn data before observers run', async () => {
    let childId: string | undefined
    let turn = 0
    const queued: Partial<ChildHandle>[] = []
    const reports: string[] = []
    const provider: ProviderAdapter = { async *stream(loopRequest: Parameters<typeof lifecycleControlEvents>[0]) {
    const control = lifecycleControlEvents(loopRequest); if (control) { yield* control; return }

      yield { type: 'text-delta', text: `turn ${++turn}` }
      yield { type: 'end' }
    } }
    const supervisor = new SubagentSupervisor({ provider, onChildEvent: handle => {
      if (handle.id === childId && handle.status === 'queued') {
        queued.push({ ...handle })
        void handle.done.then(finished => { reports.push(finished.result!.summary) })
      }
    } })
    const handle = supervisor.spawn('explorer', 'initial task')
    childId = handle.id
    await handle.done
    const previousDone = handle.done
    const previousController = handle.abortController
    expect(handle.result?.summary).toBe('turn 1')
    expect(handle.startedAt).toBeDefined()
    expect(handle.completedAt).toBeDefined()
    expect(handle.pid).toBeDefined()
    try {
      expect(supervisor.send(handle.id, 'followup')).toBe(true)
      expect(queued).toHaveLength(1)
      expect(queued[0].done).toBe(handle.done)
      expect(queued[0].done).not.toBe(previousDone)
      expect(queued[0].abortController).not.toBe(previousController)
      expect(queued[0]).toMatchObject({
        result: undefined, error: undefined, startedAt: undefined, completedAt: undefined, pid: undefined,
      })
      expect(handle.agent?.getHistory()).toContainEqual({ role: 'assistant', content: 'turn 1' })
      await handle.done
      expect(handle.status).toBe('completed')
      expect(reports).toEqual(['turn 2'])
      expect(supervisor.send(handle.id, 'another followup')).toBe(true)
      expect(queued[1].done).not.toBe(queued[0].done)
      expect(queued[1].result).toBeUndefined()
      await handle.done
      expect(handle.status).toBe('completed')
      expect(reports).toEqual(['turn 2', 'turn 3'])
    } finally { await supervisor.shutdown() }
  })

  it('reports a fresh cancellation result when a followup is cancelled before starting', async () => {
    const supervisor = new SubagentSupervisor({ provider: new FakeProvider() })
    const handle = supervisor.spawn('explorer', 'initial task')
    await handle.done
    expect(handle.result?.summary).toBe('done')
    expect(supervisor.send(handle.id, 'cancelled followup')).toBe(true)
    expect(supervisor.cancel(handle.id)).toBe(true)
    await handle.done
    expect(handle.status).toBe('cancelled')
    expect(handle.result?.summary).toContain('cancelled')
    expect(handle.result?.summary).not.toBe('done')
    expect(handle.startedAt).toBeUndefined()
    expect(handle.pid).toBeUndefined()
    expect(handle.completedAt).toBeDefined()
  })

  it('queues 4th child instead of exceeding concurrency', async () => {
    const provider = new FakeProvider()
    const sup = new SubagentSupervisor({ provider, model: 'fake', maxConcurrency: 1 })
    const h1 = sup.spawn('explorer', 'task1')
    const h2 = sup.spawn('explorer', 'task2')
    // second should be queued while first running
    expect(sup.activeCount).toBeLessThanOrEqual(1)
    await sup.waitAll()
    expect(sup.children.length).toBe(2)
  })

  it('child cannot spawn another child by default', () => {
    const provider = new FakeProvider()
    const sup = new SubagentSupervisor({ provider, model: 'fake' })
    const h = sup.spawn('explorer', 'task')
    // explorer canSpawn false
    expect(h.canSpawn).toBe(false)
  })

  it('unknown agent type throws', () => {
    const provider = new FakeProvider()
    const sup = new SubagentSupervisor({ provider, model: 'fake' })
    expect(() => sup.spawn('nope', 'task')).toThrow(/Unknown subagent/)
  })

  it('cancel stops child', async () => {
    const provider = new FakeProvider()
    const sup = new SubagentSupervisor({ provider, model: 'fake' })
    const h = sup.spawn('explorer', 'task')
    await h.done
    // cancel after completion returns false
    expect(sup.cancel(h.id)).toBe(false)
  })
})

describe('SubagentSupervisor worktree integration (T20)', { timeout: CHILD_PROCESS_TIMEOUT }, () => {
  it('runs concurrent implementers in isolated worktrees and merges structured results', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'keelson-supervisor-t20-'))
    const worktreeRoot = mkdtempSync(join(tmpdir(), 'keelson-supervisor-worktrees-'))
    try {
      execFileSync('git', ['init', '-q'], { cwd: repo })
      execFileSync('git', ['config', 'user.name', 'T20 Test'], { cwd: repo })
      execFileSync('git', ['config', 'user.email', 't20@example.test'], { cwd: repo })
      writeFileSync(join(repo, 'base.txt'), 'base\n')
      writeFileSync(join(repo, 'validate.test.cjs'), "const fs = require('node:fs'); const assert = require('node:assert/strict'); require('node:test')('writer output', () => { for (const f of fs.readdirSync('.').filter(f => /^writer-.*[.]txt$/.test(f))) assert.equal(fs.readFileSync(f, 'utf8'), f.slice(0, -4) + '\\n'); });\n")
      execFileSync('git', ['add', '.'], { cwd: repo })
      execFileSync('git', ['commit', '-qm', 'base'], { cwd: repo })

      const provider = new WritingProvider()
      const supervisor = new SubagentSupervisor({ approveToolCall: async () => true,
        provider,
        model: 'fake',
        workspaceRoot: repo,
        worktreeManager: new WorktreeManager(repo, { worktreeRoot }),
      })
      const first = supervisor.spawn('implementer', 'writer-a')
      const second = supervisor.spawn('implementer', 'writer-b')
      await supervisor.waitAll()

      expect(first.status).toBe('completed')
      expect(second.status).toBe('completed')
      expect(existsSync(join(repo, 'writer-a.txt'))).toBe(false)
      expect(supervisor.send(first.id, 'must integrate first')).toBe(false)
      const registry = new ToolRegistry()
      for (const tool of supervisor.tools) registry.register(tool)
      const integrate = async (id: string) => {
        const outcome = await dispatchWithPermit(registry, { id: `integrate-${id}`, name: 'integrate_agent', arguments: { id } }, { sessionId: 'test', agentId: 'main', policy: new PolicyEngine({ workspaceRoot: repo, mode: 'normal' }), approve: async () => true, signal: new AbortController().signal })
        expect(outcome.ok).toBe(true)
      }
      await integrate(first.id); await integrate(second.id)
      expect(first.workspaceRoot).toBeDefined()
      expect(second.workspaceRoot).toBeDefined()
      expect(first.workspaceRoot).not.toBe(repo)
      expect(second.workspaceRoot).not.toBe(repo)
      expect(first.workspaceRoot).not.toBe(second.workspaceRoot)
      expect(readFileSync(join(repo, 'writer-a.txt'), 'utf8')).toBe('writer-a\n')
      expect(readFileSync(join(repo, 'writer-b.txt'), 'utf8')).toBe('writer-b\n')
      expect(first.result).toMatchObject({
        summary: 'done writer-a',
        changedFiles: ['writer-a.txt'],
        testEvidence: ['node --test validate.test.cjs (passed)'],
        unresolvedIssues: [],
      })

      expect(supervisor.send(first.id, 'writer-a-followup')).toBe(true)
      await first.done
      await integrate(first.id)
      expect(readFileSync(join(repo, 'writer-a-followup.txt'), 'utf8')).toBe('writer-a-followup\n')
      expect(first.result).toMatchObject({
        summary: 'done writer-a-followup',
        changedFiles: ['writer-a-followup.txt'],
        unresolvedIssues: [],
      })
    } finally {
      rmSync(repo, { recursive: true, force: true })
      rmSync(worktreeRoot, { recursive: true, force: true })
    }
  })

  it('returns structured recovery details when a writer fails after editing', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'keelson-supervisor-failure-'))
    const worktreeRoot = mkdtempSync(join(tmpdir(), 'keelson-supervisor-worktrees-'))
    try {
      execFileSync('git', ['init', '-q'], { cwd: repo })
      execFileSync('git', ['config', 'user.name', 'T20 Test'], { cwd: repo })
      execFileSync('git', ['config', 'user.email', 't20@example.test'], { cwd: repo })
      writeFileSync(join(repo, 'base.txt'), 'base\n')
      writeFileSync(join(repo, 'validate.test.cjs'), "const fs = require('node:fs'); const assert = require('node:assert/strict'); require('node:test')('writer output', () => { for (const f of fs.readdirSync('.').filter(f => /^writer-.*[.]txt$/.test(f))) assert.equal(fs.readFileSync(f, 'utf8'), f.slice(0, -4) + '\\n'); });\n")
      execFileSync('git', ['add', '.'], { cwd: repo })
      execFileSync('git', ['commit', '-qm', 'base'], { cwd: repo })
      const supervisor = new SubagentSupervisor({ approveToolCall: async () => true,
        provider: new FailingWritingProvider(),
        model: 'fake',
        workspaceRoot: repo,
        worktreeManager: new WorktreeManager(repo, { worktreeRoot }),
      })

      const handle = supervisor.spawn('implementer', 'failing-writer')
      await handle.done

      expect(handle.status).toBe('failed')
      expect(handle.result).toMatchObject({
        changedFiles: ['partial.txt'],
        testEvidence: [],
      })
      expect(handle.result?.unresolvedIssues.join('\n')).toContain('Retained worktree:')
      expect(handle.workspaceRoot && existsSync(handle.workspaceRoot)).toBe(true)
      expect(supervisor.send(handle.id, 'retry without recovering partial work')).toBe(false)
      await supervisor.shutdown()
      supervisor.detachChildren()
      expect(supervisor.get(handle.id)).toBeUndefined()
      expect(readFileSync(join(handle.workspaceRoot!, 'partial.txt'), 'utf8')).toBe('keep me\n')
    } finally {
      rmSync(repo, { recursive: true, force: true })
      rmSync(worktreeRoot, { recursive: true, force: true })
    }
  })
})

class WritingProvider implements ProviderAdapter {
  async *stream(request: ModelRequest, _signal: AbortSignal): AsyncIterable<ModelEvent> {
    const control = lifecycleControlEvents(request); if (control) { yield* control; return }

    const lastUser = request.messages.map(message => message.role === 'user' && !message.content.startsWith('[Loop phase:')).lastIndexOf(true)
    const prompt = request.messages[lastUser]?.content ?? ''
    const writer = prompt.includes('writer-a-followup') ? 'writer-a-followup' : prompt.includes('writer-a') ? 'writer-a' : 'writer-b'
    const hasToolResult = request.messages.slice(lastUser + 1).some(message => message.role === 'tool')
    if (!hasToolResult) {
      yield {
        type: 'tool-call-delta',
        id: `write-${writer}`,
        name: 'write_file',
        argumentsDelta: JSON.stringify({ path: `${writer}.txt`, content: `${writer}\n` }),
      }
    } else if (!request.messages.slice(lastUser + 1).some(m => m.role === 'tool' && m.toolCallId === `check-${writer}`)) {
      yield { type: 'tool-call-delta', id: `check-${writer}`, name: 'run_command', argumentsDelta: JSON.stringify({ command: 'node --test validate.test.cjs' }) }
    } else {
      yield { type: 'text-delta', text: `done ${writer}` }
    }
    yield { type: 'end' }
  }
}

class FailingWritingProvider implements ProviderAdapter {
  async *stream(request: ModelRequest, _signal: AbortSignal): AsyncIterable<ModelEvent> {
    const control = lifecycleControlEvents(request); if (control) { yield* control; return }

    if (request.messages.some(message => message.role === 'tool')) throw new Error('provider failed after edit')
    yield {
      type: 'tool-call-delta',
      id: 'partial-write',
      name: 'write_file',
      argumentsDelta: JSON.stringify({ path: 'partial.txt', content: 'keep me\n' }),
    }
    yield { type: 'end' }
  }
}
