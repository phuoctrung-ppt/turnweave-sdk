import { lifecycleControlEvents } from '../test-utils/lifecycle.test-support.js'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createSkillRegistry } from '../skills/registry.js'
import { UsageBudget } from '../providers/budget.js'
import { processManager } from '../tools/process-manager.js'
import type { ModelEvent, ModelRequest, ProviderAdapter } from '../contracts/model.js'
import type { AgentEvent } from '../agent/events.js'
import { AgentRegistry } from './registry.js'
import { SubagentSupervisor } from './supervisor.js'
import { WorktreeManager, type WriterLease } from './worktrees.js'
import { shellTools } from '../tools/shell.js'
import { ApprovalGate } from '../session/approval.js'
import { applyCliOverrides, userConfigDir } from '../config/settings.js'
import { png } from '../images/images.test-support.js'
import { ImageStore } from '../images/store.js'
import { VisionControl } from '../providers/vision.js'
import { runChildProcess } from './process-runner.js'
import { fileTools } from '../tools/file-tools.js'

const done: ProviderAdapter = { async *stream(loopRequest: Parameters<typeof lifecycleControlEvents>[0]) {
    const control = lifecycleControlEvents(loopRequest); if (control) { yield* control; return }
 yield { type: 'text-delta', text: 'child text' }; yield { type: 'end' } } }

describe('subagent OS process boundary', () => {
  it.each(['builtin', 'custom'] as const)('forwards %s mutation once with the parent-bound child workspace', async kind => {
    const root = mkdtempSync(join(tmpdir(), 'child-mutation-'))
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }))
    const name = kind === 'builtin' ? 'write_file' : 'custom_edit'
    const notices: import('../lsp/types.js').MutationNotice[] = []
    const custom: import('../tools/registry.js').ToolDefinition = { name, description: 'fixture edit', effect: 'write', mutation: 'paths', paths: () => ['a.ts'], inputSchema: { type: 'object' }, async execute(_input, context) {
      writeFileSync(join(context.policy.workspaceRoot, 'a.ts'), 'changed'); return { ok: true, output: 'written' }
    } }
    const provider: ProviderAdapter = { async *stream(request) {
      const control = lifecycleControlEvents(request); if (control) { yield* control; return }
      const results = request.messages.filter(m => m.role === 'tool')
      if (!results.length) yield { type: 'tool-call-delta', id: 'write', name, argumentsDelta: JSON.stringify(kind === 'builtin' ? { path: 'a.ts', content: 'changed' } : {}) }
      else if (!results.some(m => m.toolName === 'run_command')) yield { type: 'tool-call-delta', id: 'check', name: 'run_command', argumentsDelta: JSON.stringify({ command: 'npm test' }) }
      else yield { type: 'text-delta', text: 'Updated and verified.' }
      yield { type: 'end' }
    } }
    try {
      await runChildProcess({ agentId: 'child', model: 'fixture', mode: 'normal', workspaceRoot: root, basePrompt: 'Edit the child workspace', message: 'Update a.ts', history: [],
        tools: [...(kind === 'builtin' ? fileTools : [custom]), ...shellTools], provider, signal: new AbortController().signal,
        approve: async () => true, onMutation: notice => notices.push(notice), onEvent() {}, onPid() {}, onHistory() {},
      })
      expect(notices.filter(n => n.source === 'file')).toEqual([{ workspaceRoot: root, paths: ['a.ts'], source: 'file' }])
      expect(notices.every(n => n.workspaceRoot === root)).toBe(true)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
  it.each([true, false])('lets a child view images only when the model can (%s); bytes are added in the parent', async canView => {
    const root = mkdtempSync(join(tmpdir(), 'child-images-'))
    writeFileSync(join(root, 'a.png'), png(1440, 900))
    const store = new ImageStore(join(root, 'store'))
    const fromWorker: ModelRequest[] = [], sent: ModelRequest[] = []
    const custom: import('../tools/registry.js').ToolDefinition = { name: 'mcp__web__shot', description: 'shot', effect: 'read', inputSchema: { type: 'object' }, async execute(_input, context) {
      return { ok: true, output: 'shot', ...(context.imageStore && { images: [context.imageStore.put(png(10, 10), 'web shot 1')] }) }
    } }
    const model: ProviderAdapter = { async *stream(request) {
      sent.push(request)
      const control = lifecycleControlEvents(request); if (control) { yield* control; return }
      if (!request.messages.some(m => m.role === 'tool')) {
        if (canView) yield { type: 'tool-call-delta', id: 'view', name: 'view_image', argumentsDelta: JSON.stringify({ paths: ['a.png'] }) }
        yield { type: 'tool-call-delta', id: 'shot', name: 'mcp__web__shot', argumentsDelta: '{}' }
      } else yield { type: 'text-delta', text: 'Looked at it.' }
      yield { type: 'end' }
    } }
    const vision = new VisionControl({ store, notify() {} }).wrap({ id: 'p', type: 'chat-completions', endpoint: 'https://p.example', model: 'm' }, model)
    const provider: ProviderAdapter = { stream(request, signal) { fromWorker.push(request); return vision.stream(request, signal) } }
    const events: AgentEvent[] = []
    try {
      await runChildProcess({ agentId: 'child', model: 'm', mode: 'plan', workspaceRoot: root, basePrompt: 'Review', message: 'Review the page in a.png', history: [], tools: [...fileTools, custom],
        provider, signal: new AbortController().signal, ...(canView && { imageStore: store }), approve: async () => true, onEvent: event => events.push(event), onPid() {}, onHistory() {} })
      expect(sent.some(request => request.tools.some(tool => tool.name === 'view_image'))).toBe(canView)
      const images = (requests: ModelRequest[]) => requests.at(-1)!.messages.flatMap(m => m.role === 'user' ? m.images ?? [] : [])
      expect(images(sent).map(image => [image.name, image.data])).toEqual(canView
        ? [['a.png', png(1440, 900).toString('base64')], ['web shot 1', png(10, 10).toString('base64')]] : [])
      expect(images(fromWorker).some(image => image.data !== undefined)).toBe(false)
      expect(events.filter(event => event.type === 'image-attached')).toHaveLength(canView ? 2 : 0)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('boots in the assigned workspace even when user config selects another invalid default project', async () => {
    const root = mkdtempSync(join(tmpdir(), 'child-config-project-'))
    const config = join(root, 'config'), defaults = join(root, 'default-project'), assigned = join(root, 'assigned-project')
    mkdirSync(config); mkdirSync(assigned); mkdirSync(join(defaults, '.keelson'), { recursive: true })
    writeFileSync(join(defaults, '.keelson', 'config.json'), '{invalid unrelated project config')
    writeFileSync(join(config, 'config.json'), JSON.stringify({ schemaVersion: 1, project: { dir: defaults }, agent: { contextWindow: 16384 } }))
    const previous = userConfigDir()
    applyCliOverrides({ configDir: config, projectDir: assigned })
    const requests: ModelRequest[] = []
    const supervisor = new SubagentSupervisor({ workspaceRoot: assigned, provider: { async *stream(request) {
    const control = lifecycleControlEvents(request); if (control) { yield* control; return }

      requests.push(request); yield { type: 'text-delta', text: 'child completed in assigned project' }; yield { type: 'end' }
    } } })
    try {
      const handle = supervisor.spawn('explorer', 'inspect the assigned workspace')
      await handle.done
      expect(handle.status).toBe('completed')
      expect(requests[0].contextWindow).toBe(16384)
    } finally { await supervisor.shutdown(); applyCliOverrides({ configDir: previous }); rmSync(root, { recursive: true, force: true }) }
  })

  it.each(['builtin', 'custom'] as const)('removes a cancelled child %s approval without leaving pending RPC work', async kind => {
    const gate = new ApprovalGate()
    let entered!: () => void
    const requested = new Promise<void>(resolve => { entered = resolve })
    let approvalSignal: AbortSignal | undefined
    let executed = false
    const toolName = kind === 'builtin' ? 'run_command' : 'custom_write'
    const provider: ProviderAdapter = { async *stream(loopRequest: Parameters<typeof lifecycleControlEvents>[0]) {
    const control = lifecycleControlEvents(loopRequest); if (control) { yield* control; return }

      yield { type: 'tool-call-delta', id: 'approval-call', name: toolName,
        argumentsDelta: JSON.stringify(kind === 'builtin' ? { command: 'printf approved' } : {}) }
      yield { type: 'end' }
    } }
    const supervisor = new SubagentSupervisor({ provider,
      ...(kind === 'custom' ? { parentTools: [{ name: toolName, description: 'custom write', effect: 'write' as const,
        inputSchema: { type: 'object', properties: {} },
        async execute() { executed = true; return { ok: true as const, output: 'written' } },
      }] } : {}),
      approveToolCall: (call, signal?: AbortSignal) => {
        approvalSignal = signal
        const pending = gate.request({ id: call.id, toolName: call.name, summary: 'child request' }, signal)
        entered()
        return pending
      },
    })
    const handle = supervisor.spawn('implementer', 'request permission')
    try {
      await requested
      expect(gate.current()?.id).toBe('approval-call')
      expect(supervisor.cancel(handle.id)).toBe(true)
      await handle.done
      expect(gate.current()).toBeUndefined()
      expect(approvalSignal?.aborted).toBe(true)
      expect(handle.status).toBe('cancelled')
      expect(handle.completionUnknown).not.toBe(true)
      expect(executed).toBe(false)
      expect(gate.acceptsChatInput()).toBe(true)
    } finally {
      gate.cancel()
      await supervisor.shutdown()
    }
  })

  it('rejects an invalid tool schema before starting a worker process', async () => {
    const supervisor = new SubagentSupervisor({ provider: done, parentTools: [{
      name: 'invalid-schema', description: 'invalid', effect: 'read', inputSchema: { type: 'object', oneOf: [] },
      async execute() { return { ok: true, output: '' } },
    }] })
    const handle = supervisor.spawn('explorer', 'validate tools')
    try {
      await handle.done
      expect(handle.status).toBe('failed')
      expect(handle.pid).toBeUndefined()
    } finally {
      if (handle.pid) { try { process.kill(handle.pid, 'SIGKILL') } catch {} }
      await supervisor.shutdown()
    }
  })

  it('executes the child in another process and wraps every child event', async () => {
    const events: AgentEvent[] = []
    const supervisor = new SubagentSupervisor({ provider: done, onEvent: event => events.push(event) })
    const handle = supervisor.spawn('explorer', 'inspect')
    await handle.done
    expect(handle.status).toBe('completed')
    expect((handle as unknown as { pid?: number }).pid).toBeTypeOf('number')
    expect((handle as unknown as { pid?: number }).pid).not.toBe(process.pid)
    expect(events.length).toBeGreaterThan(0)
    expect(events.every(event => event.type === 'subagent-event')).toBe(true)
    expect(events).toContainEqual(expect.objectContaining({ type: 'subagent-event', childId: handle.id, status: 'completed' }))
  })

  it('filters builtin tools before registration and retains history on followup', async () => {
    const requests: ModelRequest[] = []
    const registry = new AgentRegistry([{ name: 'restricted', mode: 'plan', readOnly: true, canSpawn: false, skills: false, description: 'restricted', allowedTools: ['read_file', 'run_command'] }])
    const provider: ProviderAdapter = { async *stream(request) {
    const control = lifecycleControlEvents(request); if (control) { yield* control; return }
 requests.push(request); yield { type: 'text-delta', text: 'remember this answer' }; yield { type: 'end' } } }
    const supervisor = new SubagentSupervisor({ provider, registry })
    const handle = supervisor.spawn('restricted', 'first task')
    await handle.done
    expect(requests[0].tools.map(tool => tool.name)).toEqual(['read_file'])
    expect(supervisor.send(handle.id, 'followup')).toBe(true)
    await handle.done
    expect(requests[1].messages).toContainEqual({ role: 'assistant', content: 'remember this answer' })
    expect(requests[1].messages).toContainEqual({ role: 'user', content: 'followup' })
  })

  it('cancels only the selected worker while a sibling completes', async () => {
    let entered!: () => void
    const firstEntered = new Promise<void>(resolve => { entered = resolve })
    let releaseSibling!: () => void
    const siblingGate = new Promise<void>(resolve => { releaseSibling = resolve })
    let firstSignal: AbortSignal | undefined
    let siblingSignal: AbortSignal | undefined
    const provider: ProviderAdapter = {
      async *stream(request, signal): AsyncIterable<ModelEvent> {
    const control = lifecycleControlEvents(request); if (control) { yield* control; return }

        if (request.messages.some(message => message.content.includes('blocked task'))) {
          firstSignal = signal
          entered()
          await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
        } else {
          siblingSignal = signal
          await siblingGate
        }
        yield { type: 'text-delta', text: 'done' }; yield { type: 'end' }
      },
    }
    const supervisor = new SubagentSupervisor({ provider })
    const first = supervisor.spawn('explorer', 'blocked task')
    const sibling = supervisor.spawn('explorer', 'sibling task')
    await firstEntered
    expect(supervisor.cancel(first.id)).toBe(true)
    await first.done
    expect(first.status).toBe('cancelled')
    expect(firstSignal?.aborted).toBe(true)
    expect(siblingSignal?.aborted).not.toBe(true)
    releaseSibling()
    await sibling.done
    expect(sibling.status).toBe('completed')
    expect(() => process.kill((first as unknown as { pid: number }).pid, 0)).toThrow()
  })

  it('runs builtin shell commands in the worker process', async () => {
    const root = mkdtempSync(join(tmpdir(), 'subagent-worker-'))
    const requests: ModelRequest[] = []
    const provider: ProviderAdapter = { async *stream(request) {
    const control = lifecycleControlEvents(request); if (control) { yield* control; return }

      requests.push(request)
      if (!request.messages.some(message => message.role === 'tool')) {
        yield { type: 'tool-call-delta', id: 'pid', name: 'run_command', argumentsDelta: JSON.stringify({ command: 'printf "%s" "$PPID"' }) }
      } else yield { type: 'text-delta', text: 'done' }
      yield { type: 'end' }
    } }
    try {
      const supervisor = new SubagentSupervisor({ provider, workspaceRoot: root, approveToolCall: async () => true })
      const handle = supervisor.spawn('implementer', 'run shell')
      await handle.done
      expect(handle.status).toBe('completed')
      const result = requests[1].messages.find(message => message.role === 'tool')
      expect(result?.content).toBe(String((handle as unknown as { pid: number }).pid))
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('keeps custom tool policy, identity and skill traces scoped to the child', async () => {
    const events: AgentEvent[] = []
    const registry = new AgentRegistry([{ name: 'custom', mode: 'normal', readOnly: false, canSpawn: false, skills: true, description: 'custom' }])
    const root = mkdtempSync(join(tmpdir(), 'subagent-custom-'))
    writeFileSync(join(root, 'validate.test.cjs'), "require('node:test')('custom action', () => require('node:assert/strict').equal(require('node:fs').readFileSync('custom.txt', 'utf8'), 'scoped'))")
    let identity: string | undefined
    const approvalIds: string[] = []
    const tools = [{ name: 'custom_write', description: 'custom', effect: 'write' as const, inputSchema: { type: 'object', properties: {} },
      async execute(_input: unknown, context: import('../tools/registry.js').ToolContext) {
        writeFileSync(join(root, 'custom.txt'), 'scoped')
        identity = context.agentId
        expect(context.policy.workspaceRoot).toBe(root)
        expect(context.signal.aborted).toBe(false)
        return { ok: true as const, output: 'scoped' }
      } }]
    const provider: ProviderAdapter = { async *stream(request) {
    const control = lifecycleControlEvents(request); if (control) { yield* control; return }

      if (!request.messages.some(message => message.role === 'tool')) {
        yield { type: 'tool-call-delta', id: 'custom-call', name: 'custom_write', argumentsDelta: '{}' }
        yield { type: 'tool-call-delta', id: 'skill-call', name: 'search_skills', argumentsDelta: '{"query":"inspect"}' }
      } else if (!request.messages.some(m => m.role === 'tool' && m.toolCallId === 'validate')) {
        yield { type: 'tool-call-delta', id: 'validate', name: 'run_command', argumentsDelta: JSON.stringify({ command: 'node --test validate.test.cjs' }) }
      } else yield { type: 'text-delta', text: 'done' }
      yield { type: 'end' }
    } }
    try {
      const supervisor = new SubagentSupervisor({ provider, registry, workspaceRoot: root, parentTools: [...tools, ...shellTools],
        skills: createSkillRegistry({ roots: [] }), onEvent: event => events.push(event),
        approveToolCall: async call => { approvalIds.push(call.id); return true },
      })
      const handle = supervisor.spawn('custom', 'custom task')
      await handle.done
      expect(handle.status).toBe('completed')
      expect(identity).toBe(handle.id)
      expect(approvalIds).toEqual(['custom-call', 'validate'])
      expect(events).toContainEqual(expect.objectContaining({ type: 'subagent-event', childId: handle.id,
        event: expect.objectContaining({ type: 'skill-trace' }) }))
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('shares the parent budget across processes and preserves its stop reason', async () => {
    const supervisor = new SubagentSupervisor({ provider: done, budget: new UsageBudget({ maxRequests: 3 }) })
    const first = supervisor.spawn('explorer', 'first budget task')
    await first.done
    const second = supervisor.spawn('explorer', 'second budget task')
    await second.done
    expect(first.status).toBe('completed')
    expect(second.status).toBe('failed')
    expect(second.result?.stopReason).toBe('budget_exceeded')
    expect(second.result?.unresolvedIssues.join(' ')).toContain('budget_exceeded')
  })


  it('drains the cancelled worker shell without stopping a main-process shell', async () => {
    const root = mkdtempSync(join(tmpdir(), 'subagent-cancel-shell-'))
    const provider: ProviderAdapter = { async *stream(request) {
    const control = lifecycleControlEvents(request); if (control) { yield* control; return }

      if (!request.messages.some(message => message.role === 'tool')) {
        yield { type: 'tool-call-delta', id: 'shell', name: 'run_command', argumentsDelta: JSON.stringify({ command: 'printf "%s" "$$" > child-shell.pid; sleep 30' }) }
      } else yield { type: 'text-delta', text: 'done' }
      yield { type: 'end' }
    } }
    const supervisor = new SubagentSupervisor({ provider, workspaceRoot: root, approveToolCall: async () => true })
    const mainController = new AbortController()
    const mainShell = processManager.run({ command: 'sleep 2; printf main-alive', cwd: root, signal: mainController.signal, timeoutMs: 5000 })
    try {
      const handle = supervisor.spawn('implementer', 'long shell')
      const deadline = Date.now() + 4000
      while (!existsSync(join(root, 'child-shell.pid')) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
      expect(existsSync(join(root, 'child-shell.pid'))).toBe(true)
      const shellPid = Number(readFileSync(join(root, 'child-shell.pid'), 'utf8'))
      expect(supervisor.cancel(handle.id)).toBe(true)
      await handle.done
      expect(handle.status).toBe('cancelled')
      expect(() => process.kill(shellPid, 0)).toThrow()
      expect(await mainShell).toMatchObject({ status: 'exited', exitCode: 0, stdout: 'main-alive' })
    } finally {
      await supervisor.shutdown()
      mainController.abort()
      await mainShell
      rmSync(root, { recursive: true, force: true })
    }
  }, 10000)

  it('refuses resuming a cancelled handle until the prior worker has exited', async () => {
    const supervisor = new SubagentSupervisor({ provider: done })
    const handle = supervisor.spawn('explorer', 'first')
    await handle.done
    expect(supervisor.send(handle.id, 'followup')).toBe(true)
    expect(supervisor.cancel(handle.id)).toBe(true)
    const resumed = supervisor.send(handle.id, 'racing followup')
    await supervisor.shutdown()
    expect(resumed).toBe(false)
    expect(handle.status).toBe('cancelled')
  })

  it('shuts down both a running worker and queued workers before resolving', async () => {
    let entered!: () => void
    const started = new Promise<void>(resolve => { entered = resolve })
    const provider: ProviderAdapter = { async *stream(_request, signal) {
    const control = lifecycleControlEvents(_request); if (control) { yield* control; return }

      entered()
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      yield { type: 'end' }
    } }
    const supervisor = new SubagentSupervisor({ provider, maxConcurrency: 1 })
    const first = supervisor.spawn('explorer', 'first')
    const queued = supervisor.spawn('explorer', 'queued')
    await started
    await supervisor.shutdown()
    expect(first.status).toBe('cancelled')
    expect(queued.status).toBe('cancelled')
    expect((queued as unknown as { pid?: number }).pid).toBeUndefined()
    expect(supervisor.activeCount).toBe(0)
    expect(() => process.kill((first as unknown as { pid: number }).pid, 0)).toThrow()
  })


  it('finishes cancellation with recovery details when a custom tool ignores abort', async () => {
    const root = mkdtempSync(join(tmpdir(), 'subagent-uncooperative-tool-'))
    let entered!: () => void
    const started = new Promise<void>(resolve => { entered = resolve })
    let finishTool!: () => void
    const pendingTool = new Promise<void>(resolve => { finishTool = resolve })
    let released = false
    let collected = false
    let cleaned = false
    class TestWorktrees extends WorktreeManager {
      override async acquireWriter(id: string): Promise<WriterLease> {
        return { id, workspaceRoot: root, parentRoot: root, isolated: true, release: async () => { released = true } }
      }
      override async collect(lease: WriterLease) { collected = true; return { lease, changedFiles: [], patch: '' } }
      override async cleanup() { cleaned = true; return { removed: true as const } }
    }
    const provider: ProviderAdapter = { async *stream(loopRequest: Parameters<typeof lifecycleControlEvents>[0]) {
    const control = lifecycleControlEvents(loopRequest); if (control) { yield* control; return }

      yield { type: 'tool-call-delta', id: 'blocked', name: 'uncooperative', argumentsDelta: '{}' }
      yield { type: 'end' }
    } }
    const supervisor = new SubagentSupervisor({ provider, workspaceRoot: root, approveToolCall: async () => true, worktreeManager: new TestWorktrees(root),
      parentTools: [{ name: 'uncooperative', description: 'ignores abort', effect: 'write', inputSchema: { type: 'object', properties: {} },
        async execute() { entered(); await pendingTool; return { ok: true, output: 'eventually finished' } },
      }],
    })
    try {
      const handle = supervisor.spawn('implementer', 'blocked custom tool')
      await started
      supervisor.cancel(handle.id)
      const finished = await Promise.race([handle.done.then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 1000))])
      expect(finished).toBe(true)
      await supervisor.shutdown()
      expect(handle.status).toBe('cancelled')
      expect(handle.result?.unresolvedIssues.join(' ')).toContain('completion unknown')
      expect(supervisor.send(handle.id, 'unsafe followup')).toBe(false)
      expect(released).toBe(false)
      expect(collected).toBe(false)
      expect(cleaned).toBe(false)
      expect(existsSync(root)).toBe(true)
      finishTool()
      await pendingTool
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(released).toBe(true)
    } finally { finishTool(); await supervisor.shutdown(); rmSync(root, { recursive: true, force: true }) }
  })


  it('cancels a writer waiting for a lease and releases a late lease safely', async () => {
    const root = mkdtempSync(join(tmpdir(), 'subagent-late-lease-'))
    let requestLease!: () => void
    const requested = new Promise<void>(resolve => { requestLease = resolve })
    let deliverLease!: (lease: WriterLease) => void
    const pendingLease = new Promise<WriterLease>(resolve => { deliverLease = resolve })
    let released = false
    class WaitingWorktrees extends WorktreeManager {
      override async acquireWriter() { requestLease(); return pendingLease }
    }
    const supervisor = new SubagentSupervisor({ provider: done, workspaceRoot: root, worktreeManager: new WaitingWorktrees(root) })
    const handle = supervisor.spawn('implementer', 'wait for workspace')
    await requested
    const closing = supervisor.shutdown()
    try {
      const finished = await Promise.race([closing.then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 300))])
      expect(finished).toBe(true)
      expect(handle.status).toBe('cancelled')
      expect(handle.pid).toBeUndefined()
      deliverLease({ id: handle.id, workspaceRoot: root, parentRoot: root, isolated: false, release: async () => { released = true } })
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(released).toBe(true)
    } finally {
      deliverLease({ id: handle.id, workspaceRoot: root, parentRoot: root, isolated: false, release: async () => { released = true } })
      await closing
      rmSync(root, { recursive: true, force: true })
    }
  })


  it('preserves the valid custom call approval id after a schema-rejected call', async () => {
    const root = mkdtempSync(join(tmpdir(), 'subagent-call-identity-'))
    const approvals: string[] = []
    const provider: ProviderAdapter = { async *stream(request) {
    const control = lifecycleControlEvents(request); if (control) { yield* control; return }

      const count = request.messages.filter(message => message.role === 'tool').length
      if (count === 0) {
        yield { type: 'tool-call-delta', id: 'invalid-call', name: 'custom_write', argumentsDelta: '{}' }
        yield { type: 'tool-call-delta', id: 'valid-call', name: 'custom_write', argumentsDelta: '{"value":1}' }
      } else yield { type: 'text-delta', text: 'done' }
      yield { type: 'end' }
    } }
    const supervisor = new SubagentSupervisor({ provider, workspaceRoot: root,
      limits: { maxIterations: 100, maxToolCalls: 500, maxRepeatedToolSignature: 10, maxConsecutiveErrors: 5, maxRuntimeMs: 600_000 },
      parentTools: [{ name: 'custom_write', description: 'custom', effect: 'write',
        inputSchema: { type: 'object', properties: { value: { type: 'integer' } }, required: ['value'], additionalProperties: false },
        async execute() { return { ok: true, output: 'written' } },
      }],
      approveToolCall: async call => { approvals.push(call.id); return true },
    })
    try {
      const handle = supervisor.spawn('implementer', 'validate inputs')
      await handle.done
      expect(handle.status).toBe('failed')
      // Answers that never earn verification stop as stalled rather than consuming every iteration.
      expect(handle.result).toMatchObject({ stopReason: 'no_progress', content: '' })
      expect(approvals).toEqual(['valid-call'])
    } finally { await supervisor.shutdown(); rmSync(root, { recursive: true, force: true }) }
  })

})

it('checkpoints worker lifecycle state before dispatched tools and preserves internal visibility', async () => {
  const snapshots: import('../agent/loop-snapshot.js').AgentLoopSnapshot[] = []
  const root = mkdtempSync(join(tmpdir(), 'worker-checkpoint-'))
  const provider: ProviderAdapter = { async *stream(request) {
    const control = lifecycleControlEvents(request); if (control) { yield* control; return }
    if (!request.messages.some(m => m.role === 'tool')) yield { type: 'tool-call-delta', id: 'read', name: 'list_dir', argumentsDelta: '{"path":"."}' }
    else yield { type: 'text-delta', text: 'accepted child' }
    yield { type: 'end' }
  } }
  const supervisor = new SubagentSupervisor({ provider, workspaceRoot: root, onCheckpoint: async (_handle, snapshot, messages) => {
    snapshots.push(snapshot)
    expect(messages.filter(m => m.role === 'assistant' && !m.internal).length).toBe(snapshot.state.name === 'done' ? 1 : 0)
  } })
  try {
    const child = supervisor.spawn('explorer', 'inspect')
    await child.done
    expect(child.status).toBe('completed')
    expect(snapshots.some(s => s.interrupted && s.state.toolCallCount === 1)).toBe(true)
    expect(snapshots.at(-1)).toMatchObject({ stage: 'verify', state: { name: 'done', iteration: 4 } })
  } finally { await supervisor.shutdown(); rmSync(root, { recursive: true, force: true }) }
})
