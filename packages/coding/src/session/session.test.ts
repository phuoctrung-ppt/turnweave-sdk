import { lifecycleControlEvents } from '../test-utils/lifecycle.test-support.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { execFileSync } from 'node:child_process'
import { join } from 'path'
import { applyCliOverrides, settings, userConfigDir } from '../config/settings.js'
import { ProviderError, type ModelEvent, type ModelRequest, type ProviderAdapter } from '../contracts/model.js'
import { type AgentEvent } from '../agent/events.js'
import { createSkillRegistry, type SkillRegistry } from '../skills/registry.js'
import { JsonlSessionStore } from '../sessions/store.js'
import { estimateTokens } from '../prompts/composer.js'
import { Session, describeApproval } from './session.js'

class ScriptedProvider implements ProviderAdapter {
  readonly requests: ModelRequest[] = []

  constructor(private readonly replies: string[], private readonly usage?: { inputTokens: number; outputTokens: number }) {}

  async *stream(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelEvent> {
    const control = lifecycleControlEvents(request); if (control) { yield* control; return }

    this.requests.push(structuredClone(request))
    signal.throwIfAborted()
    const reply = this.replies.shift() ?? '(hết)'
    yield { type: 'text-delta', text: reply }
    if (this.usage) yield { type: 'usage', usage: this.usage }
    yield { type: 'end' }
  }
}

function setup(provider: ProviderAdapter, events: AgentEvent[] = [], contextWindow?: number) {
  const dir = mkdtempSync(join(tmpdir(), 'session-test-'))
  const store = new JsonlSessionStore(dir)
  const session = new Session({ providerRetry: false, provider, store, model: 'fake', contextWindow, limits: baselineLoopLimits, onEvent: event => events.push(event) })
  return { dir, store, session }
}

const live = () => new AbortController().signal
const baselineLoopLimits = {
  maxIterations: 100,
  maxToolCalls: 500,
  maxRepeatedToolSignature: 10,
  maxConsecutiveErrors: 5,
  maxRuntimeMs: 600_000,
}

it('cancels spawned worker processes when the main turn is aborted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'session-child-cancel-'))
  const controller = new AbortController()
  let childEntered!: () => void
  const entered = new Promise<void>(resolve => { childEntered = resolve })
  let childSignal: AbortSignal | undefined
  const provider: ProviderAdapter = { async *stream(request, signal) {
    const control = lifecycleControlEvents(request); if (control) { yield* control; return }

    if (request.messages.some(m => m.role === 'user' && m.content.includes('Goal: blocked child'))) {
      childSignal = signal; childEntered()
    } else if (!request.messages.some(m => m.role === 'tool')) {
      yield { type: 'tool-call-delta', id: 'spawn-child', name: 'spawn_agent', argumentsDelta: '{"type":"explorer","task":"blocked child"}' }
      yield { type: 'end' }; return
    }
    if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    yield { type: 'end' }
  } }
  const session = new Session({ providerRetry: false, provider, workspaceRoot: dir, model: 'fake', store: new JsonlSessionStore(join(dir, 'sessions')), limits: baselineLoopLimits, onEvent: () => {} })
  session.approvals.onChange(request => { if (request) session.approvals.answer(true) })
  const turn = session.chat('delegate work', controller.signal)
  try {
    await entered
    controller.abort()
    await turn
    expect(session.listSubagents()[0].status).toBe('cancelled')
    expect(childSignal?.aborted).toBe(true)
  } finally { controller.abort(); await turn.catch(() => {}); await session.close(); rmSync(dir, { recursive: true, force: true }) }
})

describe('Session', () => {
  it('honors an explicit session loop allowance', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'session-explicit-limits-'))
    const provider: ProviderAdapter = { async *stream(request) {
      const controls = lifecycleControlEvents(request)
      if (controls) { yield* controls; return }
      yield { type: 'text-delta', text: 'candidate' }
      yield { type: 'end' }
    } }
    const options = {
      provider,
      store: new JsonlSessionStore(dir),
      model: 'fake',
      subagents: false,
      limits: { maxIterations: 1 },
      onEvent: () => {},
    } as ConstructorParameters<typeof Session>[0]
    const session = new Session(options)
    try {
      expect(await session.chat('answer this', live())).toMatchObject({
        finalState: 'stopped', stopReason: 'max_iterations', iterations: 1,
      })
    } finally {
      await session.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.each(['@explorer', '@agent explorer'])('rejects an agent invocation without a task: %s', input => {
    const dir = mkdtempSync(join(tmpdir(), 'session-agent-task-'))
    try {
      const session = new Session({ providerRetry: false, provider: new ScriptedProvider([]), store: new JsonlSessionStore(join(dir, 'sessions')), workspaceRoot: dir, model: 'fake', onEvent: () => {} })

      expect(session.dispatchAgent(input)).toMatchObject({ kind: 'error', message: expect.stringContaining('task') })
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('lists built-in and workspace agents for @mention completion', () => {
    const dir = mkdtempSync(join(tmpdir(), 'session-agents-'))
    try {
      mkdirSync(join(dir, '.agents', 'agents', 'custom'), { recursive: true })
      writeFileSync(join(dir, '.agents', 'agents', 'custom', 'AGENT.md'), '---\nname: custom\ndescription: Custom reviewer\nmode: plan\n---\nReview.\n')
      const session = new Session({ providerRetry: false, provider: new ScriptedProvider([]), store: new JsonlSessionStore(join(dir, 'sessions')), workspaceRoot: dir, model: 'fake', onEvent: () => {} })
      const names = session.agents().map(agent => agent.name)
      expect(names).toEqual(expect.arrayContaining(['explorer', 'planner', 'implementer', 'reviewer', 'custom']))
      expect(session.agents().find(agent => agent.name === 'custom')).toMatchObject({ description: 'Custom reviewer', mode: 'plan', readOnly: true })
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('ghi message và usage vào journal sau mỗi lượt', async () => {
    const events: AgentEvent[] = []
    const provider = new ScriptedProvider(['xin chào'], { inputTokens: 7, outputTokens: 3 })
    const { store, session } = setup(provider, events)
    await session.start()
    await session.chat('hi', live())

    const state = await store.load(session.id)
    expect(state.messages.filter(m => !m.internal).map(m => m.content)).toEqual(['hi', 'xin chào'])
    expect(state.usage).toEqual({ inputTokens: 7, outputTokens: 3 })
    expect(session.usage).toMatchObject({ inputTokens: 7, outputTokens: 3, costUsd: 'unknown' })
  })

  it('resume nạp lịch sử vào agent và không ghi lại message cũ', async () => {
    const first = new ScriptedProvider(['đã nhớ'])
    const { store, session } = setup(first)
    await session.start()
    await session.chat('nhớ mã 42', live())
    const savedId = session.id

    const second = new ScriptedProvider(['42'])
    const resumed = new Session({ providerRetry: false, provider: second, store, model: 'fake', limits: baselineLoopLimits, onEvent: () => {} })
    await resumed.resume(savedId)
    await resumed.chat('mã là gì?', live())

    const sent = second.requests[0].messages.map(m => m.content)
    expect(sent).toContain('nhớ mã 42')
    expect(sent).toContain('đã nhớ')
    const state = await store.load(savedId)
    expect(state.messages.filter(m => !m.internal).map(m => m.content)).toEqual(['nhớ mã 42', 'đã nhớ', 'mã là gì?', '42'])
  })

  it('resume phiên không tồn tại báo lỗi rõ ràng', async () => {
    const { session } = setup(new ScriptedProvider([]))
    await expect(session.resume('khong-co')).rejects.toThrow('Session not found')
  })

  it('aborts an in-flight MCP connection before waiting for Session close', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'session-mcp-close-pending-'))
    const project = join(dir, 'project')
    const configDir = join(dir, 'config')
    const marker = join(dir, 'mcp-hanging.json')
    mkdirSync(project, { recursive: true })
    mkdirSync(configDir, { recursive: true })
    writeFileSync(join(project, '.mcp.json'), JSON.stringify({ mcpServers: { hanging: { command: process.execPath, args: [join(process.cwd(), 'tests/fixtures/mcp/stdio-server.mjs'), marker, 'hang'], timeoutMs: 5000 } } }))
    const previousProject = settings.project.dir
    const previousConfig = userConfigDir()
    applyCliOverrides({ configDir, projectDir: previousProject })
    const session = new Session({ providerRetry: false, provider: new ScriptedProvider([]), workspaceRoot: project, store: new JsonlSessionStore(join(dir, 'sessions')), model: 'fake', mcp: true, onEvent: () => {} })
    try {
      await session.start()
      await vi.waitFor(() => expect(session.mcpStatus()[0]?.state).toBe('connecting'))
      const closeStarted = Date.now()
      await session.close()

      expect(Date.now() - closeStarted).toBeLessThan(1000)
      expect(session.mcpStatus()).toEqual([])
    } finally {
      await session.close()
      applyCliOverrides({ configDir: previousConfig, projectDir: previousProject })
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reconnects MCP resources after reset and reload', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'session-mcp-lifecycle-'))
    const project = join(dir, 'project')
    const configDir = join(dir, 'config')
    const marker = join(dir, 'mcp-started.json')
    mkdirSync(project, { recursive: true })
    mkdirSync(configDir, { recursive: true })
    writeFileSync(join(project, '.mcp.json'), JSON.stringify({ mcpServers: { fixture: { command: process.execPath, args: [join(process.cwd(), 'tests/fixtures/mcp/stdio-server.mjs'), marker] } } }))
    const previousProject = settings.project.dir
    const previousConfig = userConfigDir()
    applyCliOverrides({ configDir, projectDir: previousProject })
    const session = new Session({ providerRetry: false, provider: new ScriptedProvider([]), workspaceRoot: project, store: new JsonlSessionStore(join(dir, 'sessions')), model: 'fake', mcp: true, onEvent: () => {} })
    try {
      await session.start()
      await vi.waitFor(() => expect(session.mcpStatus()[0]).toMatchObject({ state: 'connected', toolCount: 1 }))
      expect(session.mcpStatus()[0]?.toolCount).toBe(1)
      const initialPid = JSON.parse(readFileSync(marker, 'utf-8')).pid as number

      const savedSessionId = session.id
      await session.reset()
      await vi.waitFor(() => expect(session.mcpStatus()[0]).toMatchObject({ state: 'connected', toolCount: 1 }))
      expect(session.mcpStatus()[0]?.toolCount).toBe(1)
      const resetPid = JSON.parse(readFileSync(marker, 'utf-8')).pid as number
      expect(resetPid).not.toBe(initialPid)

      await session.resume(savedSessionId)
      await vi.waitFor(() => expect(session.mcpStatus()[0]).toMatchObject({ state: 'connected', toolCount: 1 }))
      const resumePid = JSON.parse(readFileSync(marker, 'utf-8')).pid as number
      expect(resumePid).not.toBe(resetPid)

      await session.reloadMcp()
      await vi.waitFor(() => expect(session.mcpStatus()[0]).toMatchObject({ state: 'connected', toolCount: 1 }))
      expect(session.mcpStatus()[0]?.toolCount).toBe(1)
      const reloadPid = JSON.parse(readFileSync(marker, 'utf-8')).pid as number
      expect(reloadPid).not.toBe(resumePid)
    } finally {
      applyCliOverrides({ configDir: previousConfig, projectDir: previousProject })
      await session.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reset tạo context mới nhưng phiên cũ vẫn nạp được', async () => {
    const { store, session } = setup(new ScriptedProvider(['một', 'hai']))
    await session.start()
    await session.chat('a', live())
    const oldId = session.id

    await session.reset()
    expect(session.id).not.toBe(oldId)
    expect(session.contextStats().messages).toBe(0)

    const old = await store.load(oldId)
    expect(old.messages.filter(m => !m.internal).map(m => m.content)).toEqual(['a', 'một'])
    expect(old.status).toBe('ended')
  })

  it('compact không ghi trùng message khi lượt sau được lưu', async () => {
    // This fixture deliberately sends a large instruction alongside the default
    // skill/tool catalog. Give it sufficient context under request budgeting.
    const provider = new ScriptedProvider(['r1', 'r2'])
    const { store, session } = setup(provider, [], 16384)
    await session.start()
    await session.chat('x'.repeat(9000), live())
    const { removedMessages } = await session.compact()
    expect(removedMessages).toBeGreaterThanOrEqual(0)
    await session.chat('tiếp', live())

    const state = await store.load(session.id)
    const contents = state.messages.filter(m => !m.internal).map(m => m.content)
    expect(contents.filter(c => c === 'tiếp')).toHaveLength(1)
    expect(contents.filter(c => c === 'r2')).toHaveLength(1)
  })

  it('automatically compacts resumed history before the next provider request exceeds its budget', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'session-auto-compact-'))
    const store = new JsonlSessionStore(dir)
    const previous = { ...settings.context }
    settings.context.recentTokens = 200
    settings.context.summaryTokens = 100
    try {
      await store.append('large', { type: 'session-start', at: 't0' })
      await store.append('large', { type: 'loop-checkpoint', messages: [
        { role: 'user', content: 'preserve this objective' },
        { role: 'assistant', content: 'x'.repeat(12_000) },
        { role: 'user', content: 'latest request' },
      ] })
      const provider = new ScriptedProvider(['answer'])
      const session = new Session({ providerRetry: false, provider, store, model: 'fake', contextWindow: 8192, limits: baselineLoopLimits, onEvent: () => {} })
      await session.resume('large')

      await session.chat('continue', live())

      expect(provider.requests[0].messages.some(message => message.content.includes('WorkingSummary v2'))).toBe(true)
      expect(estimateTokens(JSON.stringify(provider.requests[0].messages)) + estimateTokens(JSON.stringify(provider.requests[0].tools))).toBeLessThan(8192)
      await session.close()
    } finally {
      Object.assign(settings.context, previous)
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('falls back to the bounded deterministic summary when refinement exceeds its budget', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'session-summary-budget-'))
    const store = new JsonlSessionStore(dir)
    const previous = { ...settings.context }
    settings.context.llmSummary = true
    settings.context.recentTokens = 20
    settings.context.summaryTokens = 2000
    const session = new Session({ providerRetry: false,
      provider: new ScriptedProvider(['answer']), store, model: 'fake', contextWindow: 16384, limits: baselineLoopLimits, onEvent: () => {},
      summarizer: { summarize: async input => ({ ...input, goal: 'refined '.repeat(2000) }) },
    })
    try {
      await session.start()
      await session.chat('goal artifact:asset-1', live())
      await session.compact()

      const summary = (await store.load(session.id)).messages.find(message => message.role === 'user' && message.content.includes('WorkingSummary v2:'))
      expect(summary?.content).toContain('goal artifact:asset-1')
      expect(summary?.content).toContain('artifact:asset-1')
      expect(summary?.content).not.toContain('refined refined')
    } finally {
      Object.assign(settings.context, previous)
      await session.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('does not call the provider during default deterministic compaction', async () => {
    const provider = new ScriptedProvider(['r1', 'r2'])
    const { session } = setup(provider, [], 16384)
    const previous = { ...settings.context }
    settings.context.recentTokens = 20
    settings.context.summaryTokens = 2000
    try {
      await session.start()
      await session.chat('x'.repeat(9000), live())
      const before = provider.requests.length

      await session.compact()

      expect(provider.requests.length).toBe(before)
    } finally {
      Object.assign(settings.context, previous)
      await session.close()
    }
  })

  it('does not change in-memory history when the compaction checkpoint fails', async () => {
    const { dir, store, session } = setup(new ScriptedProvider(['answer']))
    const previous = { ...settings.context }
    settings.context.recentTokens = 20
    settings.context.summaryTokens = 2000
    let appendSpy: ReturnType<typeof vi.spyOn> | undefined
    try {
      await session.start()
      await session.chat('x'.repeat(9000), live())
      const before = session.contextStats()
      const append = store.append.bind(store)
      appendSpy = vi.spyOn(store, 'append').mockImplementation(async (id, event) => {
        if (event.type === 'loop-checkpoint') throw new Error('checkpoint unavailable')
        await append(id, event)
      })

      await expect(session.compact()).rejects.toThrow('checkpoint unavailable')

      expect(session.contextStats()).toEqual(before)
    } finally {
      appendSpy?.mockRestore()
      Object.assign(settings.context, previous)
      await session.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('does not persist a partial checkpoint when compaction is aborted', async () => {
    let summarizerEntered!: () => void
    const entered = new Promise<void>(resolve => { summarizerEntered = resolve })
    const dir = mkdtempSync(join(tmpdir(), 'session-compact-abort-'))
    const store = new JsonlSessionStore(dir)
    const provider = new ScriptedProvider(['r1', 'r2'])
    const previous = { ...settings.context }
    settings.context.llmSummary = true
    settings.context.recentTokens = 20
    settings.context.summaryTokens = 2000
    const summarizerSession = new Session({ providerRetry: false,
      provider, store, model: 'fake', contextWindow: 16384, limits: baselineLoopLimits, onEvent: () => {},
      summarizer: {
        async summarize(input, signal) {
          summarizerEntered()
          await new Promise<never>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true })
          })
          return input
        },
      },
    })
    try {
      await summarizerSession.start()
      await summarizerSession.chat('x'.repeat(9000), live())
      const before = await store.load(summarizerSession.id)
      const controller = new AbortController()
      const compaction = summarizerSession.compact(controller.signal)
      await entered
      controller.abort()

      await expect(compaction).rejects.toThrow()
      expect((await store.load(summarizerSession.id)).messages).toEqual(before.messages)
    } finally {
      Object.assign(settings.context, previous)
      await summarizerSession.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('hủy lượt không làm mất session và lượt sau vẫn chạy được', async () => {
    const provider = new ScriptedProvider(['sau hủy'])
    const { store, session } = setup(provider)
    await session.start()
    const controller = new AbortController()
    controller.abort()
    await session.chat('bị hủy', controller.signal).catch(() => undefined)
    await session.chat('mới', live())

    const state = await store.load(session.id)
    expect(state.messages.filter(m => !m.internal).map(m => m.content)).toEqual(['bị hủy', 'mới', 'sau hủy'])
    expect(provider.requests).toHaveLength(1)
  })
})

describe('describeApproval', () => {
  it('xóa file được cảnh báo không thể hoàn tác', () => {
    const view = describeApproval({ id: 'c', name: 'delete_file', arguments: { path: 'a.ts' } })
    expect(view.summary).toContain('cannot be undone')
  })

  it('write_file hiển thị diff so với file hiện tại', () => {
    const view = describeApproval({ id: 'c', name: 'write_file', arguments: { path: 'no-such-file-xyz.ts', content: 'a\nb\n' } })
    expect(view.summary).toContain('no-such-file-xyz.ts')
    expect(view.diff?.[0]).toBe('+2 / -0')
  })

  it('run_command hiển thị đúng command người dùng sẽ duyệt', () => {
    const view = describeApproval({ id: 'c', name: 'run_command', arguments: { command: 'npm test' } })
    expect(view.summary).toBe('$ npm test')
  })
})

describe('Session providers', () => {
  const entries = [
    { id: 'ollama', type: 'ollama' as const, endpoint: 'http://local', model: 'local-m' },
    { id: 'cloud', type: 'anthropic' as const, endpoint: 'https://cloud.example/v1/messages', model: 'cloud-m', apiKey: '' },
  ]

  function build(activeId: string, createAdapter: (id: string) => ProviderAdapter) {
    const dir = mkdtempSync(join(tmpdir(), 'session-prov-'))
    const session = new Session({ providerRetry: false,
      store: new JsonlSessionStore(dir),
      entries,
      activeId,
      createAdapter: entry => createAdapter(entry.id),
      onEvent: () => {},
    })
    return session
  }

  it('dùng provider và model đang active, hiển thị đúng provider thực tế', () => {
    const session = build('cloud', () => new ScriptedProvider([]))
    expect(session.provider).toEqual({ id: 'cloud', endpoint: 'https://cloud.example/v1/messages' })
    expect(session.model).toBe('cloud-m')
  })

  it('sends medium reasoning by default and keeps a session choice across providers', async () => {
    const script = new ScriptedProvider(['a', 'b', 'c'])
    const gateway = (id: string) => ({ id, type: 'chat-completions' as const, endpoint: `https://${id}.example/v1/chat/completions`, model: 'm' })
    const session = new Session({ providerRetry: false, store: new JsonlSessionStore(mkdtempSync(join(tmpdir(), 'session-reason-'))),
      entries: [...entries, gateway('one'), gateway('two')], activeId: 'one', createAdapter: () => script, onEvent: () => {} })
    await session.chat('một', live())
    session.setReasoning('max')
    session.setProvider('two')
    await session.chat('hai', live())
    session.setProvider('cloud')
    await session.chat('ba', live())
    expect(script.requests.map(request => request.reasoningEffort)).toEqual(['medium', 'xhigh', undefined])
    expect(session.reasoningStatus()).toEqual({ level: 'max', reason: 'protocol' })
  })

  it('setProvider đổi adapter và model cho lượt sau', async () => {
    const local = new ScriptedProvider(['từ local'])
    const cloud = new ScriptedProvider(['từ cloud'])
    const session = build('ollama', id => (id === 'cloud' ? cloud : local))
    await session.chat('một', live())

    session.setProvider('cloud')
    await session.chat('hai', live())

    expect(local.requests).toHaveLength(1)
    expect(cloud.requests).toHaveLength(1)
    expect(cloud.requests[0].model).toBe('cloud-m')
    expect(session.provider.id).toBe('cloud')
  })

  it('setProvider với id chưa khai báo báo lỗi và giữ provider cũ', async () => {
    const local = new ScriptedProvider(['vẫn local'])
    const session = build('ollama', () => local)
    expect(() => session.setProvider('khong-co')).toThrow('is not declared')
    expect(session.provider.id).toBe('ollama')
    await session.chat('x', live())
    expect(local.requests).toHaveLength(1)
  })

  it('không đổi provider khi đang có lượt chạy', async () => {
    const provider = new ScriptedProvider(['ok'])
    const session = build('ollama', () => provider)
    const running = session.chat('x', live())
    expect(() => session.setProvider('cloud')).toThrow('Cannot change provider while a turn is running')
    await running
  })

  it('doctor báo credential thiếu của provider đang active mà không lộ giá trị', async () => {
    const session = build('cloud', () => new ScriptedProvider([]))
    const checks = await session.doctor()
    const credential = checks.find(check => check.name === 'Credential')
    expect(credential?.status).toBe('error')
    expect(credential?.detail).toContain('apiKey is empty')
  })

  it('liệt kê provider đã cấu hình và đánh dấu provider đang dùng', () => {
    const session = build('ollama', () => new ScriptedProvider([]))
    expect(session.providers().map(p => [p.id, p.active])).toEqual([['ollama', true], ['cloud', false]])
  })
})

class EventProvider implements ProviderAdapter {
  readonly requests: ModelRequest[] = []

  constructor(private readonly turns: ModelEvent[][]) {}

  async *stream(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelEvent> {
    const control = lifecycleControlEvents(request); if (control) { yield* control; return }

    this.requests.push(structuredClone(request))
    signal.throwIfAborted()
    for (const event of this.turns.shift() ?? [{ type: 'end' as const }]) yield event
  }
}

function workflowSession(provider: ProviderAdapter, skills: SkillRegistry, workspaceRoot: string, events: AgentEvent[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'session-workflow-'))
  const session = new Session({ providerRetry: false,
    provider,
    store: new JsonlSessionStore(dir),
    model: 'fake',
    workspaceRoot,
    skills,
    limits: baselineLoopLimits,
    onEvent: event => events.push(event),
  })
  return { session, events }
}

function writeWorkflowSkills(root: string): SkillRegistry {
  const write = (dirName: string, name: string, body: string) => {
    const dir = join(root, dirName)
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'SKILL.md'),
      `---\nname: ${name}\ndescription: ${name} workflow\ndisable-model-invocation: true\n---\n${body}\n`,
      'utf-8',
    )
  }
  write('plan', 'plan', '# PLAN BODY\nReturn a plan and acceptance criteria.')
  write('implement', 'implement', '# IMPLEMENT BODY\nKeep task and verification linked.')
  return createSkillRegistry({ roots: [{ scope: 'bundled', path: root }] })
}

describe('Session skills catalog', () => {
  it('reloadSkills đưa skill mới từ đĩa vào system prompt của lượt sau', async () => {
    const base = mkdtempSync(join(tmpdir(), 'session-reload-'))
    const skillsRoot = join(base, 'skills')
    mkdirSync(skillsRoot, { recursive: true })
    const skills = createSkillRegistry({ roots: [{ scope: 'project', path: skillsRoot }] })
    const provider = new EventProvider([[{ type: 'text-delta', text: 'a' }, { type: 'end' }], [{ type: 'text-delta', text: 'b' }, { type: 'end' }]])
    const { session } = workflowSession(provider, skills, base)

    try {
      await session.chat('một', live())
      expect(session.skillCatalog()).toMatch(/No skills loaded|^\s*$/)

      mkdirSync(join(skillsRoot, 'fresh'))
      writeFileSync(
        join(skillsRoot, 'fresh', 'SKILL.md'),
        '---\nname: fresh\ndescription: skill vừa thêm\n---\n# body\n',
        'utf-8',
      )
      expect(session.reloadSkills()).toContain('Reloaded 1 skill')
      expect(session.skillCatalog()).toContain('fresh')

      await session.chat('hai', live())
      expect(String(provider.requests[1].messages[0].content)).toContain('fresh')
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
})

describe('Session workflows', () => {
  it('/plan runs read-only and does not auto-transition to implement', async () => {
    const base = mkdtempSync(join(tmpdir(), 'session-plan-'))
    const workspace = join(base, 'workspace')
    const skillsRoot = join(base, 'skills')
    mkdirSync(workspace, { recursive: true })
    mkdirSync(skillsRoot, { recursive: true })
    const skills = writeWorkflowSkills(skillsRoot)
    const provider = new EventProvider([
      [
        { type: 'tool-call-delta', id: 'w1', name: 'write_file', argumentsDelta: JSON.stringify({ path: 'blocked.txt', content: 'x' }) },
        { type: 'end' },
      ],
      [{ type: 'text-delta', text: 'kế hoạch' }, { type: 'end' }],
      [{ type: 'text-delta', text: 'vẫn ở chế độ lập kế hoạch' }, { type: 'end' }],
    ])
    const events: AgentEvent[] = []
    const { session } = workflowSession(provider, skills, workspace, events)

    try {
      await session.start()
      const dispatch = session.dispatchWorkflow('/plan add a cache layer')
      expect(dispatch.kind).toBe('workflow')
      if (dispatch.kind !== 'workflow') return

      await session.runWorkflow(dispatch.invocation, live())

      expect(existsSync(join(workspace, 'blocked.txt'))).toBe(false)
      expect(session.policyMode).toBe('plan')
      expect(events.find(event => event.type === 'workflow-start')).toMatchObject({
        workflow: 'plan',
        mode: 'plan',
        skill: { name: 'plan' },
      })
      expect(events.some(event => event.type === 'workflow-start' && event.workflow === 'implement')).toBe(false)
      expect(provider.requests[1].messages.find(message => message.role === 'tool')).toMatchObject({
        content: expect.stringContaining('denied'),
      })

      await session.chat('vẫn lập kế hoạch', live())
      expect(String(provider.requests[2].messages[0].content)).toMatch(/PLAN MODE/)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('/implement records verification evidence for the task and keeps it on the next invocation', async () => {
    const base = mkdtempSync(join(tmpdir(), 'session-implement-'))
    const workspace = join(base, 'workspace')
    const skillsRoot = join(base, 'skills')
    mkdirSync(workspace, { recursive: true })
    mkdirSync(skillsRoot, { recursive: true })
    writeFileSync(join(workspace, 'check.test.cjs'), "require('node:test')('passes', () => {})\n")
    const skills = writeWorkflowSkills(skillsRoot)
    const provider = new EventProvider([
      [
        { type: 'tool-call-delta', id: 'c1', name: 'run_command', argumentsDelta: JSON.stringify({ command: 'node --test' }) },
        { type: 'end' },
      ],
      [{ type: 'text-delta', text: 'đã kiểm chứng' }, { type: 'end' }],
    ])
    const { session } = workflowSession(provider, skills, workspace)
    session.approvals.onChange(() => session.approvals.answer(true))

    try {
      await session.start()
      const first = session.dispatchWorkflow('/implement T15')
      expect(first.kind).toBe('workflow')
      if (first.kind !== 'workflow') return

      await session.runWorkflow(first.invocation, live())

      expect(session.policyMode).toBe('normal')
      expect(session.taskEvidence('T15')).toMatchObject([
        { taskId: 'T15', command: 'node --test', success: true },
      ])

      const second = session.dispatchWorkflow('/implement T15')
      expect(second.kind).toBe('workflow')
      if (second.kind !== 'workflow') return
      expect(second.invocation.prompt).toContain('node --test')
      expect(second.invocation.prompt).toContain('T15')
      expect(second.invocation.prompt).toMatch(/pass|succeeded|success/i)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
})


describe('Session review regressions', () => {
  afterEach(() => vi.unstubAllGlobals())

  it.each(['list_dir', 'read_file'])('does not restart a workflow after a stalled %s loop', async name => {
    const base = mkdtempSync(join(tmpdir(), 'workflow-stop-'))
    try {
      writeFileSync(join(base, 'read.txt'), 'hello')
      const skills = writeWorkflowSkills(base)
      const turns: ModelEvent[][] = Array.from({ length: 12 }, (_, i) => [
        { type: 'tool-call-delta', id: `repeat-${i}`, name, argumentsDelta: JSON.stringify({ path: name === 'read_file' ? 'read.txt' : '.' }) },
        { type: 'end' },
      ])
      const provider = new EventProvider(turns)
      const { session } = workflowSession(provider, skills, base)
      const dispatch = session.dispatchWorkflow('/plan T42')
      if (dispatch.kind !== 'workflow') throw new Error('missing workflow')
      const result = await session.runWorkflow(dispatch.invocation, live())
      // Refusing the withdrawn file reader hits the existing 5-error guard
      // after 3 real reads. Other tools retain the 10-call repetition guard.
      const calls = name === 'read_file' ? 8 : 10
      expect(result.stopReason).toBe(name === 'read_file' ? 'max_consecutive_errors' : 'repeated_tool_call')
      expect(result.toolCallCount).toBe(calls)
      expect(provider.requests).toHaveLength(calls)
    } finally { rmSync(base, { recursive: true, force: true }) }
  })

  it.each(['true', 'node --test missing.test.js', 'node --test missing.test.js; true', 'node --test missing.test.js || true'])('does not accept %s as successful test evidence', async command => {
    const base = mkdtempSync(join(tmpdir(), 'workflow-evidence-'))
    try {
      const provider = new EventProvider([
        [{ type: 'tool-call-delta', id: 'check', name: 'run_command', argumentsDelta: JSON.stringify({ command }) }, { type: 'end' }],
        [{ type: 'text-delta', text: 'reviewed' }, { type: 'end' }],
        [{ type: 'text-delta', text: 'still unverified' }, { type: 'end' }],
        [{ type: 'text-delta', text: 'cannot verify' }, { type: 'end' }],
      ])
      const { session } = workflowSession(provider, writeWorkflowSkills(base), base)
      session.approvals.onChange(() => session.approvals.answer(true))
      const dispatch = session.dispatchWorkflow('/implement T42')
      if (dispatch.kind !== 'workflow') throw new Error('missing workflow')
      const result = await session.runWorkflow(dispatch.invocation, live())
      // Unverifiable answers are rejected; with no tool progress between them the turn stops early instead of burning maxIterations.
      expect(provider.requests.length).toBeLessThan(30)
      expect(result.toolCallCount).toBe(1)
      expect(result).toMatchObject({ content: '', finalState: 'stopped', stopReason: 'no_progress' })
    } finally { rmSync(base, { recursive: true, force: true }) }
  })

  it('clears outputs on reset and restores only the resumed session outputs with exact outcomes', async () => {
    const base = mkdtempSync(join(tmpdir(), 'outputs-isolation-'))
    try {
      writeFileSync(join(base, 'read.txt'), 'Error: this is valid file content')
      const provider = new EventProvider([
        [{ type: 'tool-call-delta', id: 'good', name: 'read_file', argumentsDelta: JSON.stringify({ path: 'read.txt' }) }, { type: 'end' }],
        [{ type: 'tool-call-delta', id: 'bad', name: 'read_file', argumentsDelta: JSON.stringify({ path: 'missing.txt' }) }, { type: 'end' }],
        [{ type: 'text-delta', text: 'done' }, { type: 'end' }],
      ])
      const { session } = workflowSession(provider, createSkillRegistry({ roots: [] }), base)
      await session.start()
      await session.chat('read both', live())
      const saved = session.id
      const outputs = session.toolOutputs()
      expect(outputs.map(output => [output.id, output.name, output.ok])).toEqual([['good', 'read_file', true], ['bad', 'read_file', false]])
      await session.reset()
      expect(session.toolOutputs()).toEqual([])
      await session.resume(saved)
      expect(session.toolOutputs()).toEqual(outputs)
    } finally { rmSync(base, { recursive: true, force: true }) }
  })

  it('rejects ambiguous session ID prefixes and resolves a unique prefix', async () => {
    const { session, store } = setup(new ScriptedProvider([]))
    await store.append('shared-a', { type: 'session-start', at: new Date().toISOString() })
    await store.append('shared-b', { type: 'session-start', at: new Date().toISOString() })
    await expect(session.resume('shared-')).rejects.toThrow(/multiple|ambiguous/i)
    await session.resume('shared-a')
    expect(session.id).toBe('shared-a')
    await store.append('unique-id', { type: 'session-start', at: new Date().toISOString() })
    await session.resume('unique-')
    expect(session.id).toBe('unique-id')
  })

  it('lists configured model choices only for the active provider type and endpoint', async () => {
    const session = new Session({ providerRetry: false,
      provider: new ScriptedProvider([]), subagents: false, activeId: 'one', model: 'current', onEvent: () => {},
      entries: [
        { id: 'one', type: 'anthropic', endpoint: 'https://example.test/api', model: 'first' },
        { id: 'two', type: 'anthropic', endpoint: 'https://example.test/api', model: 'second' },
        { id: 'other', type: 'anthropic', endpoint: 'https://other.test/api', model: 'private' },
      ],
    })
    expect(await session.models()).toEqual(['current', 'first', 'second'])
  })

  it('lists Ollama models from its configured endpoint and reports discovery errors', async () => {
    const session = new Session({ providerRetry: false, provider: new ScriptedProvider([]), subagents: false, activeId: 'local', onEvent: () => {}, entries: [
      { id: 'local', type: 'ollama', endpoint: 'http://local.test:8080', model: 'current' },
    ] })
    const fetcher = vi.fn(async (url: URL) => {
      expect(String(url)).toBe('http://local.test:8080/api/tags')
      return new Response(JSON.stringify({ models: [{ name: 'available' }, { name: 'current' }] }))
    })
    vi.stubGlobal('fetch', fetcher)
    expect(await session.models()).toEqual(['current', 'available'])
    vi.stubGlobal('fetch', async () => new Response('unavailable', { status: 503 }))
    await expect(session.models()).rejects.toThrow(/Ollama.*503/)
  })

  it('shows onboarding when active provider credentials are empty without making network requests', () => {
    const session = new Session({ providerRetry: false, provider: new ScriptedProvider([]), subagents: false, activeId: 'cloud', onEvent: () => {}, entries: [
      { id: 'cloud', type: 'anthropic', endpoint: 'https://example.test', model: 'model', apiKey: '   ' },
    ] })
    vi.stubGlobal('fetch', () => { throw new Error('network forbidden') })
    expect(session.needsOnboarding).toBe(true)
  })
})


describe('Session response retry', () => {
  it('persists retry usage and continuation without appending the user prompt or repeating completed tools', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'session-retry-'))
    writeFileSync(join(dir, 'check.test.cjs'), "require('node:test')('write once', () => require('node:assert/strict').equal(require('node:fs').readFileSync('written.txt','utf8'), 'once'))")
    const requests: ModelRequest[] = []
    const provider: ProviderAdapter = {
      async *stream(request) {
    const control = lifecycleControlEvents(request); if (control) { yield* control; return }

        requests.push(structuredClone(request))
        if (requests.length === 1) {
          yield { type: 'tool-call-delta', id: 'write-once', name: 'write_file', argumentsDelta: JSON.stringify({ path: 'written.txt', content: 'once' }) }
          yield { type: 'end' }
        } else if (requests.length === 2) {
          throw new ProviderError('unavailable', 'try again', true)
        } else if (requests.length === 3) {
          yield { type: 'tool-call-delta', id: 'validate-write', name: 'run_command', argumentsDelta: JSON.stringify({ command: 'node --test check.test.cjs' }) }; yield { type: 'end' }
        } else {
          yield { type: 'text-delta', text: 'recovered' }
          yield { type: 'usage', usage: { inputTokens: 3, outputTokens: 2 } }
          yield { type: 'end' }
        }
      },
    }
    const store = new JsonlSessionStore(join(dir, 'sessions'))
    const session = new Session({ providerRetry: false, provider, store, workspaceRoot: dir, model: 'fake', subagents: false, onEvent: () => {} })
    session.approvals.onChange(() => session.approvals.answer(true))
    try {
      await session.start()
      await expect(session.chat('write once', live())).rejects.toThrow('try again')
      expect(session.canRetry).toBe(true)
      const result = await session.retry(live())
      expect(result.content).toBe('recovered')
      expect(session.canRetry).toBe(false)
      expect(session.isRunning()).toBe(false)
      expect(session.toolOutputs()).toHaveLength(2)
      expect(readFileSync(join(dir, 'written.txt'), 'utf8')).toBe('once')
      const state = await store.load(session.id)
      expect(state.messages.filter(message => message.role === 'user' && !message.internal)).toEqual([{ role: 'user', content: 'write once' }])
      expect(state.messages.filter(message => message.role === 'tool')).toHaveLength(2)
      expect(state.usage).toEqual({ inputTokens: 3, outputTokens: 2 })
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})


describe('Session reset and onboarding', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('does not mutate the active session while reset is rejected during a running turn', async () => {
    let release!: () => void
    const waiting = new Promise<void>(resolve => { release = resolve })
    const provider: ProviderAdapter = { async *stream(loopRequest: Parameters<typeof lifecycleControlEvents>[0]) {
    const control = lifecycleControlEvents(loopRequest); if (control) { yield* control; return }
 await waiting; yield { type: 'text-delta', text: 'done' }; yield { type: 'end' } } }
    const { session, store } = setup(provider)
    const id = session.id
    const running = session.chat('keep', live())
    try {
      await expect(session.reset()).rejects.toThrow(/Cannot reset while a turn is running/)
      expect(session.id).toBe(id)
    } finally { release(); await running }
    expect((await store.load(id)).messages.filter(m => !m.internal).map(message => message.content)).toEqual(['keep', 'done'])
  })

  it('derives onboarding from config availability and explicit config credentials without probing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'onboarding-config-'))
    const previous = userConfigDir()
    applyCliOverrides({ configDir: dir })
    const entry = { id: 'cloud', type: 'anthropic' as const, endpoint: 'https://example.test', model: 'model', apiKey: 'test-key' }
    const makeSession = (apiKey: string) => new Session({ providerRetry: false, provider: new ScriptedProvider([]), subagents: false, activeId: 'cloud', onEvent: () => {}, entries: [{ ...entry, apiKey }] })
    try {
      expect(makeSession('test-key').needsOnboarding).toBe(true)
      writeFileSync(join(dir, 'config.json'), JSON.stringify({ schemaVersion: 1 }))
      expect(makeSession('test-key').needsOnboarding).toBe(false)
      vi.stubEnv('SESSION_TEST_KEY', 'ambient key is ignored')
      expect(makeSession('').needsOnboarding).toBe(true)
    } finally { applyCliOverrides({ configDir: previous }); rmSync(dir, { recursive: true, force: true }) }
  })})


it('restores legacy message-only outputs as unknown and structured journal outcomes exactly', async () => {
  const { session, store } = setup(new ScriptedProvider([]))
  await store.append('legacy', { type: 'session-start', at: 't0' })
  await store.append('legacy', { type: 'message', message: { role: 'tool', toolCallId: 'legacy-call', toolName: 'read_file', content: 'Error: valid file text' } })
  await store.append('legacy', { type: 'tool-finished', callId: 'known-good', toolName: 'read_file', success: true, content: 'success', at: 't1' })
  await store.append('legacy', { type: 'tool-finished', callId: 'known-bad', toolName: 'run_command', success: false, content: 'failure', at: 't2' })
  await session.resume('legacy')
  expect(session.toolOutputs()).toEqual([
    { id: 'legacy-call', name: 'read_file', ok: undefined, output: 'Error: valid file text' },
    { id: 'known-good', name: 'read_file', ok: true, output: 'success' },
    { id: 'known-bad', name: 'run_command', ok: false, output: 'failure' },
  ])
})

describe('Session asynchronous mutation ownership', () => {
  it.each(['resume', 'reset'] as const)('blocks new turns and another session switch while %s awaits journal work', async operation => {
    const dir = mkdtempSync(join(tmpdir(), 'session-switch-race-'))
    let release!: () => void
    let entered!: () => void
    const waiting = new Promise<void>(resolve => { release = resolve })
    const blocked = new Promise<void>(resolve => { entered = resolve })
    let pause = false
    class DelayedStore extends JsonlSessionStore {
      override async load(id: string) {
        if (pause && operation === 'resume' && id === 'saved') { entered(); await waiting }
        return super.load(id)
      }
      override async append(id: string, event: Parameters<JsonlSessionStore['append']>[1]) {
        if (pause && operation === 'reset' && event.type === 'session-end') { entered(); await waiting }
        return super.append(id, event)
      }
    }
    const store = new DelayedStore(dir)
    const session = new Session({ providerRetry: false, provider: new ScriptedProvider(['old answer', 'new answer']), store, model: 'fake', subagents: false, onEvent: () => {} })
    let switching: Promise<unknown> | undefined
    try {
      await session.start()
      await session.chat('old prompt', live())
      const oldId = session.id
      await store.append('saved', { type: 'session-start', at: 't0' })
      await store.append('saved', { type: 'message', message: { role: 'user', content: 'saved prompt' } })
      pause = true
      switching = operation === 'resume' ? session.resume('saved') : session.reset()
      await blocked
      expect(session.isRunning()).toBe(true)
      await expect(session.chat('racing prompt', live())).rejects.toThrow(/turn is running|run is already active/i)
      await expect(session.reset()).rejects.toThrow(/turn is running|run is already active/i)
      await expect(session.resume('saved')).rejects.toThrow(/turn is running|run is already active/i)
      expect(() => session.setModel('racing-model')).toThrow(/turn is running|run is already active/i)
      await expect(session.setName('racing-name')).rejects.toThrow(/turn is running|run is already active/i)
      await expect(session.setTags(['racing-tag'])).rejects.toThrow(/turn is running|run is already active/i)
      await expect(session.compact()).rejects.toThrow(/turn is running|run is already active/i)
      release()
      await switching
      pause = false
      expect(session.isRunning()).toBe(false)
      await session.chat('new prompt', live())
      expect((await store.load(oldId)).messages.filter(m => !m.internal).map(message => message.content)).toEqual(['old prompt', 'old answer'])
      expect((await store.load(session.id)).messages.filter(m => !m.internal).map(message => message.content)).toEqual(operation === 'resume'
        ? ['saved prompt', 'new prompt', 'new answer'] : ['new prompt', 'new answer'])
    } finally { release(); await switching?.catch(() => {}); rmSync(dir, { recursive: true, force: true }) }
  })

  it('retains turn ownership until messages and usage are flushed to the original journal', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'session-flush-race-'))
    let release!: () => void
    let entered!: () => void
    const waiting = new Promise<void>(resolve => { release = resolve })
    const blocked = new Promise<void>(resolve => { entered = resolve })
    class DelayedStore extends JsonlSessionStore {
      override async append(id: string, event: Parameters<JsonlSessionStore['append']>[1]) {
        if (event.type === 'loop-checkpoint') { entered(); await waiting }
        return super.append(id, event)
      }
    }
    const store = new DelayedStore(dir)
    const session = new Session({ providerRetry: false, provider: new ScriptedProvider(['answer'], { inputTokens: 7, outputTokens: 3 }), store, model: 'fake', subagents: false, onEvent: () => {} })
    const id = session.id
    const running = session.chat('original', live())
    try {
      await blocked
      expect(session.isRunning()).toBe(true)
      await expect(session.resume('other')).rejects.toThrow(/turn is running|run is already active/i)
      await expect(session.reset()).rejects.toThrow(/turn is running|run is already active/i)
      await expect(session.chat('second', live())).rejects.toThrow(/turn is running|run is already active/i)
      release()
      await running
      expect(session.isRunning()).toBe(false)
      expect(session.id).toBe(id)
      const state = await store.load(id)
      expect(state.messages.filter(m => !m.internal).map(message => message.content)).toEqual(['original', 'answer'])
      expect(state.usage).toEqual({ inputTokens: 7, outputTokens: 3 })
    } finally { release(); await running.catch(() => {}); rmSync(dir, { recursive: true, force: true }) }
  })

  it('releases session-switch ownership after a failed lookup', async () => {
    const { session } = setup(new ScriptedProvider(['still usable']))
    await expect(session.resume('missing-session')).rejects.toThrow('Session not found')
    expect(session.isRunning()).toBe(false)
    expect((await session.chat('continue', live())).content).toBe('still usable')
  })
})

it('attributes verification tools from a retried implement response without replaying the workflow', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'workflow-retry-evidence-'))
  const requests: ModelRequest[] = []
  const provider: ProviderAdapter = {
    async *stream(request) {
    const control = lifecycleControlEvents(request); if (control) { yield* control; return }

      requests.push(structuredClone(request))
      if (requests.length === 1) throw new ProviderError('unavailable', 'temporary outage', true)
      if (requests.length === 2 || requests.length === 4) {
        yield { type: 'tool-call-delta', id: `retry-check-${requests.length}`, name: 'run_command', argumentsDelta: JSON.stringify({ command: 'node --test' }) }
        yield { type: 'end' }
      } else {
        yield { type: 'text-delta', text: 'T42 checked' }
        yield { type: 'end' }
      }
    },
  }
  try {
    writeFileSync(join(dir, 'check.test.cjs'), "require('node:test')('passes', () => {})\n")
    const { session } = workflowSession(provider, writeWorkflowSkills(dir), dir)
    session.approvals.onChange(() => session.approvals.answer(true))
    const dispatch = session.dispatchWorkflow('/implement T42')
    if (dispatch.kind !== 'workflow') throw new Error('missing workflow')
    await expect(session.runWorkflow(dispatch.invocation, live())).rejects.toThrow('temporary outage')
    expect(session.canRetry).toBe(true)
    expect((await session.retry(live())).content).toBe('T42 checked')
    expect(session.taskEvidence('T42')).toMatchObject([{ taskId: 'T42', command: 'node --test', success: true }])
    expect(requests).toHaveLength(3)
    expect(requests[2].messages.filter(message => message.role === 'user' && message.content === dispatch.invocation.prompt)).toHaveLength(1)
    await session.chat('unrelated conversation', live())
    expect(session.taskEvidence('T42')).toHaveLength(1)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it.each(['resume', 'reset'] as const)('closes the resulting session only after pending %s completes', async operation => {
  const dir = mkdtempSync(join(tmpdir(), 'session-close-switch-'))
  let release!: () => void
  let entered!: () => void
  const waiting = new Promise<void>(resolve => { release = resolve })
  const blocked = new Promise<void>(resolve => { entered = resolve })
  const endedIds: string[] = []
  let pause = false
  class DelayedStore extends JsonlSessionStore {
    override async load(id: string) {
      if (pause && operation === 'resume' && id === 'saved') { entered(); await waiting }
      return super.load(id)
    }
    override async append(id: string, event: Parameters<JsonlSessionStore['append']>[1]) {
      if (event.type === 'session-end') {
        if (pause && operation === 'reset') { entered(); await waiting }
        endedIds.push(id)
        return
      }
      return super.append(id, event)
    }
  }
  const store = new DelayedStore(dir)
  const session = new Session({ providerRetry: false, provider: new ScriptedProvider([]), store, model: 'fake', subagents: false, onEvent: () => {} })
  let switching: Promise<unknown> | undefined
  let closing: Promise<void> | undefined
  try {
    await session.start()
    await store.append('saved', { type: 'session-start', at: 't0' })
    pause = true
    switching = operation === 'resume' ? session.resume('saved') : session.reset()
    await blocked
    let closed = false
    closing = session.close().then(() => { closed = true })
    // The in-memory close marker drains within this event-loop tick; no filesystem timing assumptions.
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(closed).toBe(false)
    release()
    await switching
    await closing
    expect(endedIds.at(-1)).toBe(session.id)
    expect(endedIds).toHaveLength(2)
    expect(session.isRunning()).toBe(false)
  } finally { release(); await switching?.catch(() => {}); await closing?.catch(() => {}); rmSync(dir, { recursive: true, force: true }) }
})

it('completes worker gates when its runtime journal is inside the workspace', async () => {
  const root = mkdtempSync(join(tmpdir(), 'child-journal-'))
  const store = new JsonlSessionStore(join(root, 'sessions'))
  let requests = 0
  const provider: ProviderAdapter = { async *stream(request) {
    requests++
    const controls = lifecycleControlEvents(request)
    if (controls) { yield* controls; return }
    yield { type: 'text-delta', text: 'inspected' }; yield { type: 'end' }
  } }
  const session = new Session({ providerRetry: false, workspaceRoot: root, store, provider, model: 'fake', limits: baselineLoopLimits, onEvent: () => {} })
  try {
    await session.start()
    expect((await session.runAgent('explorer', 'inspect')).stopReason).toBe('completed')
    expect(requests).toBe(2)
    const state = await store.load(session.id)
    expect(Object.values(state.childLoops)[0].snapshot.state.name).toBe('done')
  } finally { await session.close(); rmSync(root, { recursive: true, force: true }) }
})

it('persists direct-child usage as well as main usage before closing the session', async () => {
  const root = mkdtempSync(join(tmpdir(), 'child-usage-'))
  const store = new JsonlSessionStore(join(root, 'sessions'))
  const provider: ProviderAdapter = { async *stream(request) {
    const controls = lifecycleControlEvents(request)
    if (controls) { yield* controls; return }
    yield { type: 'text-delta', text: 'inspected' }; yield { type: 'usage', usage: { inputTokens: 7, outputTokens: 3 } }; yield { type: 'end' }
  } }
  const session = new Session({ providerRetry: false, workspaceRoot: root, store, provider, model: 'fake', limits: baselineLoopLimits, onEvent: () => {} })
  try {
    await session.start()
    await session.runAgent('explorer', 'inspect')
    await session.chat('answer too', live())
    await session.close()
    expect((await store.load(session.id)).usage).toEqual({ inputTokens: 14, outputTokens: 6 })
  } finally { await session.close(); rmSync(root, { recursive: true, force: true }) }
})

it('keeps a retryable gate and its counters intact across manual compaction', async () => {
  let failVerify = true
  const phases: string[] = []
  const provider: ProviderAdapter = { async *stream(request) {
    const phase = /^\[Loop phase: (\w+)\]/.exec([...request.messages].reverse().find(m => m.role === 'user' && m.content.startsWith('[Loop phase:'))?.content ?? '')?.[1] ?? 'execution'
    phases.push(phase)
    if (phase === 'verify' && failVerify) { failVerify = false; throw new ProviderError('unavailable', 'retry gate', true) }
    const controls = lifecycleControlEvents(request, 'analysis')
    if (controls) { yield* controls; return }
    // An analysis answer needs a tool result first.
    if (!request.messages.some(m => m.role === 'tool')) yield { type: 'tool-call-delta', id: 'ls', name: 'list_dir', argumentsDelta: '{"path":"."}' }
    else yield { type: 'text-delta', text: 'candidate' }
    yield { type: 'end' }
  } }
  const { dir, session, store } = setup(provider, [], 16384)
  try {
    await session.start()
    await expect(session.chat('x'.repeat(9000), live())).rejects.toThrow('retry gate')
    const before = (await store.load(session.id)).activeLoop!
    await session.compact()
    expect(session.canRetry).toBe(true)
    expect(await session.retry(live())).toMatchObject({ content: 'candidate', iterations: 5, finalState: 'done' })
    expect(phases).toEqual(['preparation', 'execution', 'execution', 'verify', 'verify'])
    expect((await store.load(session.id)).activeLoop!.id).toBe(before.id)
  } finally { await session.close(); rmSync(dir, { recursive: true, force: true }) }
})


it('restores a completed child patch as paused recovery data without applying or replaying it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'child-patch-resume-'))
  const git = (args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' })
  git(['init', '-q']); git(['config', 'user.name', 'Test']); git(['config', 'user.email', 'test@example.test'])
  writeFileSync(join(root, '.gitignore'), 'sessions/\n')
  writeFileSync(join(root, 'check.test.cjs'), "require('node:test')('child patch', () => require('node:assert/strict').equal(require('node:fs').readFileSync('change.txt','utf8'), 'child'))")
  git(['add', '.']); git(['commit', '-qm', 'test fixture'])
  let pauseMain = true
  let executions = 0
  const requests: ModelRequest[] = []
  const provider: ProviderAdapter = { async *stream(request) {
    const child = request.messages.some(m => m.role === 'user' && m.content.includes('Goal: staged child'))
    if (!child && pauseMain) throw new ProviderError('unavailable', 'pause main', true)
    const controls = lifecycleControlEvents(request)
    if (controls) { yield* controls; return }
    if (!child) { requests.push(request); yield { type: 'text-delta', text: 'Recovered patch details' } }
    else if (!request.messages.some(m => m.role === 'tool' && m.toolCallId === 'child-write')) {
      executions++
      yield { type: 'tool-call-delta', id: 'child-write', name: 'write_file', argumentsDelta: '{"path":"change.txt","content":"child"}' }
    } else if (!request.messages.some(m => m.role === 'tool' && m.toolCallId === 'child-check')) {
      yield { type: 'tool-call-delta', id: 'child-check', name: 'run_command', argumentsDelta: '{"command":"node --test check.test.cjs"}' }
    } else yield { type: 'text-delta', text: 'child patch ready' }
    yield { type: 'end' }
  } }
  const store = new JsonlSessionStore(join(root, 'sessions'))
  const session = new Session({ providerRetry: false, workspaceRoot: root, store, provider, model: 'fake', limits: baselineLoopLimits, onEvent: () => {} })
  session.approvals.onChange(() => session.approvals.answer(true))
  let worktree: string | undefined
  let resumed: Session | undefined
  try {
    await session.start()
    await expect(session.chat('pause parent', live())).rejects.toThrow('pause main')
    const child = session.startAgent({ name: 'implementer', task: 'staged child' })
    await child.done
    worktree = child.workspaceRoot
    expect(child.status).toBe('completed')
    expect(child.pendingIntegration).toBe(true)
    expect(existsSync(join(root, 'change.txt'))).toBe(false)
    await session.close()
    pauseMain = false
    resumed = new Session({ providerRetry: false, workspaceRoot: root, store, provider, model: 'fake', limits: baselineLoopLimits, onEvent: () => {} })
    await resumed.resume(session.id)
    await resumed.chat('show retained work', live())
    expect(requests.at(-1)!.messages.some(m => m.content.includes('[Paused subagent after restore]') && m.content.includes(worktree!) && m.content.includes('child patch ready'))).toBe(true)
    expect(executions).toBe(1)
    expect(existsSync(join(root, 'change.txt'))).toBe(false)
  } finally {
    await session.close(); await resumed?.close()
    if (worktree && worktree !== root) git(['worktree', 'remove', '--force', worktree])
    rmSync(root, { recursive: true, force: true })
  }
})


it('restores plan policy for a retry of the same paused task', async () => {
  const root = mkdtempSync(join(tmpdir(), 'plan-resume-'))
  const store = new JsonlSessionStore(join(root, 'sessions'))
  let failExecution = true
  const provider: ProviderAdapter = { async *stream(request) {
    const controls = lifecycleControlEvents(request)
    if (controls) { yield* controls; return }
    if (failExecution) { failExecution = false; throw new ProviderError('unavailable', 'retry paused execution', true) }
    if (!request.messages.some(m => m.role === 'tool')) yield { type: 'tool-call-delta', id: 'attempt-write', name: 'write_file', argumentsDelta: '{"path":"forbidden.txt","content":"no"}' }
    else yield { type: 'text-delta', text: 'readonly answer' }
    yield { type: 'end' }
  } }
  const original = new Session({ providerRetry: false, workspaceRoot: root, store, provider, model: 'fake', subagents: false, limits: baselineLoopLimits, onEvent: () => {} })
  let resumed: Session | undefined
  try {
    await original.start(); original.setPolicyMode('plan')
    await expect(original.chat('inspect only', live())).rejects.toThrow('retry paused execution')
    await original.close()
    resumed = new Session({ providerRetry: false, workspaceRoot: root, store, provider, model: 'fake', subagents: false, limits: baselineLoopLimits, onEvent: () => {} })
    resumed.approvals.onChange(() => resumed!.approvals.answer(true))
    await resumed.resume(original.id)
    expect(resumed.policyMode).toBe('plan')
    await resumed.retry(live())
    expect(existsSync(join(root, 'forbidden.txt'))).toBe(false)
    expect(resumed.toolOutputs()).toContainEqual(expect.objectContaining({ id: 'attempt-write', ok: false }))
  } finally { await original.close(); await resumed?.close(); rmSync(root, { recursive: true, force: true }) }
})

it('keeps direct-writer request consumption and original deadline during parent integration', async () => {
  const root = mkdtempSync(join(tmpdir(), 'direct-writer-budget-'))
  const git = (args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' })
  git(['init', '-q']); git(['config', 'user.name', 'Test']); git(['config', 'user.email', 'test@example.test'])
  writeFileSync(join(root, '.gitignore'), 'sessions/\n')
  // A code file, so the default review mode still reviews the change and spends its request.
  writeFileSync(join(root, 'check.test.cjs'), "require('node:test')('writer patch', () => require('node:assert/strict').equal(require('node:fs').readFileSync('change.js','utf8'), 'child'))")
  git(['add', '.']); git(['commit', '-qm', 'test fixture'])
  let rejected = 0
  let requests = 0
  const provider: ProviderAdapter = { async *stream(request) {
    requests++
    const child = request.messages.some(m => m.role === 'user' && m.content.includes('Goal: direct writer'))
    const prompt = [...request.messages].reverse().find(m => m.role === 'user' && m.content.startsWith('[Loop phase:'))?.content ?? ''
    if (child && prompt.startsWith('[Loop phase: verify]') && rejected++ < 45) {
      yield { type: 'text-delta', text: JSON.stringify({ passed: false, criterionIds: ['c1'], evidenceIds: ['child-check'], issues: ['Refine the description of the change'] }) }
      yield { type: 'end' }; return
    }
    const controls = lifecycleControlEvents(request)
    if (controls) { yield* controls; return }
    if (child && !request.messages.some(m => m.role === 'tool' && m.toolCallId === 'child-write')) {
      yield { type: 'tool-call-delta', id: 'child-write', name: 'write_file', argumentsDelta: '{"path":"change.js","content":"child"}' }
    } else if (!request.messages.some(m => m.role === 'tool' && m.toolCallId === (child ? 'child-check' : 'parent-check'))) {
      yield { type: 'tool-call-delta', id: child ? 'child-check' : 'parent-check', name: 'run_command', argumentsDelta: '{"command":"node --test check.test.cjs"}' }
    } else yield { type: 'text-delta', text: child ? 'child ready' : 'parent checked' }
    yield { type: 'end' }
  } }
  const store = new JsonlSessionStore(join(root, 'sessions'))
  // Verify rejections are the device that consumes the child's request budget here.
  const session = new Session({ providerRetry: false, workspaceRoot: root, store, provider, model: 'fake', limits: { ...baselineLoopLimits, maxConsecutiveRejections: Infinity }, onEvent: () => {} })
  session.approvals.onChange(() => session.approvals.answer(true))
  try {
    await session.start()
    const result = await session.runAgent('implementer', 'direct writer')
    expect(result).toMatchObject({ finalState: 'stopped', stopReason: 'max_iterations', iterations: 100, content: '' })
    expect(requests).toBe(100)
    const state = await store.load(session.id)
    const child = Object.values(state.childLoops)[0].snapshot
    expect(child.state.iteration).toBe(96)
    expect(state.activeLoop!.state.startedAt).toBe(child.state.startedAt)
    expect(state.childSettlements[Object.keys(state.childLoops)[0]]).toMatchObject({ pendingIntegration: false, mergeStatus: 'applied' })
  } finally { await session.close(); rmSync(root, { recursive: true, force: true }) }
}, 15_000)
describe('Session provider retry', () => {
  class FlakyProvider implements ProviderAdapter {
    calls = 0
    constructor(private readonly failures: number) {}
    async *stream(request: ModelRequest): AsyncIterable<ModelEvent> {
      const control = lifecycleControlEvents(request); if (control) { yield* control; return }
      if (this.calls++ < this.failures) throw new ProviderError('rate_limit', 'HTTP 429', true)
      yield { type: 'text-delta', text: 'ok' }
      yield { type: 'end' }
    }
  }

  it('retries a transient provider failure in place and reports each retry', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'session-retry-'))
    const provider = new FlakyProvider(2)
    const events: AgentEvent[] = []
    const session = new Session({ provider, workspaceRoot: dir, model: 'fake', subagents: false, store: new JsonlSessionStore(join(dir, 'sessions')),
      providerRetry: { maxRetries: 3, baseDelayMs: 1, maxDelayMs: 5 }, onEvent: event => events.push(event) })
    try {
      expect((await session.chat('hi', live())).content).toBe('ok')
      expect(provider.calls).toBe(3)
      expect(events.filter(event => event.type === 'progress' && event.message.includes('retrying'))).toHaveLength(2)
    } finally {
      await session.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('surfaces the failure at once when retry is disabled', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'session-retry-'))
    const provider = new FlakyProvider(1)
    const session = new Session({ provider, workspaceRoot: dir, model: 'fake', subagents: false, store: new JsonlSessionStore(join(dir, 'sessions')),
      providerRetry: false, onEvent: () => {} })
    try {
      await expect(session.chat('hi', live())).rejects.toMatchObject({ code: 'rate_limit' })
      expect(provider.calls).toBe(1)
      expect(session.canRetry).toBe(true)
    } finally {
      await session.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('Session auto-loaded skills', () => {
  function autoLoadSkills(root: string): SkillRegistry {
    const dir = join(root, 'skills', 'design')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), '---\nname: design\ndescription: ui rules\nauto-load: [ui, giao diện]\n---\n# DESIGN RULES BODY\n', 'utf-8')
    return createSkillRegistry({ roots: [{ scope: 'bundled', path: join(root, 'skills') }] })
  }

  const markerCount = (request: ModelRequest) =>
    request.messages.map(message => message.content.split('<auto-loaded-skill name="design">').length - 1)
      .reduce((sum, count) => sum + count, 0)

  it('loads a matching skill into the turn once per session and reports the load', async () => {
    const root = mkdtempSync(join(tmpdir(), 'session-auto-load-'))
    const provider = new EventProvider([[{ type: 'text-delta', text: 'a' }, { type: 'end' }], [{ type: 'text-delta', text: 'b' }, { type: 'end' }]])
    const events: AgentEvent[] = []
    const { session } = workflowSession(provider, autoLoadSkills(root), root, events)
    try {
      await session.chat('làm giao diện trang login', live())
      await session.chat('chỉnh UI tiếp', live())

      expect(markerCount(provider.requests[0])).toBe(1)
      expect(provider.requests[0].messages.some(message => message.content.includes('# DESIGN RULES BODY'))).toBe(true)
      expect(markerCount(provider.requests[provider.requests.length - 1])).toBe(1)
      expect(events).toContainEqual({ type: 'skill-trace', event: expect.objectContaining({ action: 'load', outcome: 'ok', skill: expect.objectContaining({ name: 'design' }) }) })
    } finally {
      await session.close()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('does not load skills when the message has no keyword or auto-load is off', async () => {
    const root = mkdtempSync(join(tmpdir(), 'session-auto-load-off-'))
    const provider = new EventProvider([[{ type: 'text-delta', text: 'a' }, { type: 'end' }], [{ type: 'text-delta', text: 'b' }, { type: 'end' }]])
    const skills = autoLoadSkills(root)
    const { session } = workflowSession(provider, skills, root)
    const off = new Session({ provider, store: new JsonlSessionStore(mkdtempSync(join(tmpdir(), 'session-auto-load-store-'))), model: 'fake', workspaceRoot: root, skills, limits: baselineLoopLimits, autoLoadSkills: false, onEvent: () => {} })
    try {
      await session.chat('write release notes', live())
      await off.chat('fix the ui', live())

      expect(markerCount(provider.requests[0])).toBe(0)
      expect(markerCount(provider.requests[provider.requests.length - 1])).toBe(0)
    } finally {
      await session.close()
      await off.close()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('does not load a skill again after resuming a session that already has it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'session-auto-load-resume-'))
    const storeDir = mkdtempSync(join(tmpdir(), 'session-auto-load-resume-store-'))
    const skills = autoLoadSkills(root)
    const first = new EventProvider([[{ type: 'text-delta', text: 'a' }, { type: 'end' }]])
    const session = new Session({ provider: first, store: new JsonlSessionStore(storeDir), model: 'fake', workspaceRoot: root, skills, limits: baselineLoopLimits, onEvent: () => {} })
    const second = new EventProvider([[{ type: 'text-delta', text: 'b' }, { type: 'end' }]])
    const resumed = new Session({ provider: second, store: new JsonlSessionStore(storeDir), model: 'fake', workspaceRoot: root, skills, limits: baselineLoopLimits, onEvent: () => {} })
    try {
      await session.start()
      await session.chat('fix the ui', live())
      await resumed.resume(session.id)
      await resumed.chat('more ui tweaks', live())

      expect(markerCount(second.requests[0])).toBe(1)
    } finally {
      await session.close()
      await resumed.close()
      rmSync(root, { recursive: true, force: true })
      rmSync(storeDir, { recursive: true, force: true })
    }
  })
})
