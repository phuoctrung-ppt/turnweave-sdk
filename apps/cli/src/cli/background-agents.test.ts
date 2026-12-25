import { lifecycleControlEvents } from '@turnweave/coding/test-utils/lifecycle.test-support.js'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { ModelRequest, ProviderAdapter } from '@turnweave/coding/contracts/model.js'
import { ProviderError } from '@turnweave/coding/contracts/model.js'
import { JsonlSessionStore } from '@turnweave/coding/sessions/store.js'
import { Session } from '@turnweave/coding/session/session.js'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}
function fixture(options: { blockMain?: boolean; blockRetrieval?: boolean; failSummary?: boolean; longReport?: boolean; stallAfterReport?: boolean; retrievalQueries?: string[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'background-agent-'))
  const childEntered = deferred(), releaseChild = deferred(), mainEntered = deferred(), releaseMain = deferred()
  const retrievalEntered = deferred(), releaseRetrieval = deferred()
  const requests: ModelRequest[] = []
  const background: boolean[] = []
  const provider: ProviderAdapter = { async *stream(request, signal) {
    const control = lifecycleControlEvents(request); if (control) { yield* control; return }

    const child = request.messages.some(message => message.role === 'user' && message.content.includes('Goal: child task'))
    if (child) {
      childEntered.resolve()
      await Promise.race([releaseChild.promise, new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))])
      signal.throwIfAborted()
      yield { type: 'text-delta', text: options.longReport ? 'Child verified finding 42. '.repeat(160) : 'Child verified finding 42' }
    } else {
      requests.push(structuredClone(request))
      if (options.blockMain && requests.length === 1) { mainEntered.resolve(); await releaseMain.promise }
      const report = request.messages.some(m => m.content.includes('[Subagent report]'))
      if (report && options.failSummary) throw new ProviderError('rate_limit', 'try again', true)
      if (options.stallAfterReport) yield { type: 'tool-call-delta', id: `stall-${requests.length}`, name: 'list_dir', argumentsDelta: '{"path":"."}' }
      else yield { type: 'text-delta', text: report ? 'Main reviewed finding 42' : 'Main is available' }
    }
    yield { type: 'end' }
  } }
  const store = new JsonlSessionStore(join(dir, 'sessions'))
  const session = new Session({ providerRetry: false, provider, workspaceRoot: dir, model: 'fake', store,
    limits: { maxIterations: 100, maxToolCalls: 500, maxRepeatedToolSignature: 10, maxConsecutiveErrors: 5, maxRuntimeMs: 600_000 },
    onEvent: () => {},
    ...((options.retrievalQueries || options.blockRetrieval) && { codeSearch: () => ({ start: () => {}, setMode: () => {}, search: async () => ({ indexed: false, mode: 'lexical' as const, hits: [], warnings: [] }), context: async (_root: string, query: string) => {
      options.retrievalQueries?.push(query)
      if (options.blockRetrieval && query === 'implement from findings') { retrievalEntered.resolve(); await releaseRetrieval.promise }
      return ''
    }, release: async () => {}, close: async () => {} }) }),
  })
  session.onBackgroundRun(running => background.push(running))
  return { dir, session, store, requests, background, childEntered, releaseChild, mainEntered, releaseMain, retrievalEntered, releaseRetrieval,
    async cleanup() { releaseChild.resolve(); releaseMain.resolve(); releaseRetrieval.resolve(); await session.close(); rmSync(dir, { recursive: true, force: true }) } }
}
const signal = () => new AbortController().signal

describe('background subagent handoff', () => {
  it('includes a report that arrives during asynchronous retrieval in the imminent model request', async () => {
    const f = fixture({ blockRetrieval: true })
    try {
      const child = f.session.startAgent({ name: 'explorer', task: 'child task' })
      await f.childEntered.promise
      const main = f.session.chat('implement from findings', signal())
      await f.retrievalEntered.promise
      f.releaseChild.resolve(); await child.done
      f.releaseRetrieval.resolve()
      expect((await main).content).toBe('Main reviewed finding 42')
      expect(f.requests).toHaveLength(1)
      expect(f.requests[0].messages.filter(m => m.role === 'user' && !m.content.startsWith('[Loop phase:')).at(-1)?.content).toContain('Child verified finding 42')
    } finally { await f.cleanup() }
  })

  it('delivers a completed child before the next model step of an active main turn', async () => {
    const f = fixture({ blockMain: true })
    try {
      const main = f.session.chat('continue the implementation', signal())
      await f.mainEntered.promise
      const child = f.session.startAgent({ name: 'explorer', task: 'child task' })
      await f.childEntered.promise
      f.releaseChild.resolve(); await child.done
      f.releaseMain.resolve()
      expect((await main).content).toBe('Main reviewed finding 42')
      expect(f.requests).toHaveLength(2)
      expect(f.requests[1].messages.filter(m => m.role === 'user' && !m.content.startsWith('[Loop phase:')).at(-1)?.content).toContain('Child verified finding 42')
      expect(f.background).toEqual([])
    } finally { await f.cleanup() }
  })

  it.each([
    { toolName: 'wait_agent', settling: false },
    { toolName: 'wait_agent', settling: true },
    { toolName: 'list_dir', settling: false },
    { toolName: 'search_code', settling: false },
    { toolName: 'run_command', settling: false },
  ])('wakes a repetition-stopped loop only on new child evidence ($toolName, settling=$settling)', async ({ toolName, settling }) => {
    const dir = mkdtempSync(join(tmpdir(), 'background-polling-'))
    const childEntered = deferred(), releaseChild = deferred()
    const requests: ModelRequest[] = []
    const background: boolean[] = []
    let childId: string
    const provider: ProviderAdapter = { async *stream(request, childSignal) {
    const control = lifecycleControlEvents(request); if (control) { yield* control; return }

      if (request.messages.some(message => message.role === 'user' && message.content.includes('Goal: child task'))) {
        childEntered.resolve()
        await Promise.race([releaseChild.promise, new Promise<void>(resolve => childSignal.addEventListener('abort', () => resolve(), { once: true }))])
        childSignal.throwIfAborted()
        yield { type: 'text-delta', text: 'Actual child result 42' }
      } else {
        requests.push(structuredClone(request))
        if (request.messages.some(message => message.content.includes('[Subagent report]'))) {
          yield { type: 'text-delta', text: 'Main used actual child result 42' }
        } else {
          // A native batch is advertised before recovery sees its results;
          // the hard guard must still stop it and allow only new evidence to wake main.
          const count = ['search_code', 'run_command'].includes(toolName) ? 10 : 1
          for (let i = 0; i < count; i++) yield { type: 'tool-call-delta', id: `poll-${requests.length}-${i}`, name: toolName, argumentsDelta: JSON.stringify(toolName === 'wait_agent' ? { id: childId }
            : toolName === 'search_code' ? { query: 'missing' } : toolName === 'run_command' ? { command: 'printf stable' } : { path: '.' }) }
        }
      }
      yield { type: 'end' }
    } }
    const store = new JsonlSessionStore(join(dir, 'sessions'))
    const session = new Session({ providerRetry: false, provider, workspaceRoot: dir, store, model: 'fake', limits: { maxIterations: 100, maxToolCalls: 500, maxRepeatedToolSignature: 10, maxConsecutiveErrors: 5, maxRuntimeMs: 600_000 }, onEvent: () => {} })
    session.approvals.onChange(() => session.approvals.answer(true))
    session.onBackgroundRun(active => background.push(active))
    try {
      const child = session.startAgent({ name: 'explorer', task: 'child task' })
      childId = child.id
      await childEntered.promise
      // A worker can have a terminal status while workspace cleanup/release and
      // its done promise are still pending. Polling must await the final report.
      if (settling) child.status = 'completed'
      expect(await session.chat('Use the child result to finish', signal()))
        .toMatchObject({ stopReason: 'repeated_tool_call', toolCallCount: 10 })
      expect(session.isRunning()).toBe(false)
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(background).toEqual([])
      releaseChild.resolve(); await child.done
      await vi.waitFor(() => expect(background).toEqual([true, false]))
      const initialRequests = ['search_code', 'run_command'].includes(toolName) ? 1 : 10
      expect(requests).toHaveLength(initialRequests + 1)
      expect(requests[initialRequests].messages.some(message => message.role === 'user' && message.content.includes('Actual child result 42'))).toBe(true)
      expect((await store.load(session.id)).messages.filter(m => m.role === 'assistant' && !m.internal).at(-1)?.content).toBe('Main used actual child result 42')
    } finally { releaseChild.resolve(); await session.close(); rmSync(dir, { recursive: true, force: true }) }
  })

  it.each(['max_iterations', 'max_tool_calls', 'max_consecutive_errors', 'timeout', 'budget_exceeded'] as const)(
    'does not resume on child evidence after %s', async stopReason => {
      const f = fixture()
      try {
        const child = f.session.startAgent({ name: 'explorer', task: 'child task' })
        await f.childEntered.promise
        // Inject only the hard-stop boundary. The actual report scheduling,
        // worker lifecycle and persistence still run through the real Session.
        const agent = (f.session as unknown as { agent: { chat: () => unknown } }).agent
        const stub = vi.spyOn(agent, 'chat').mockResolvedValueOnce({ content: '', iterations: 1, toolCallCount: 0, stopReason })
        expect(await f.session.chat('main goal', signal())).toMatchObject({ stopReason })
        stub.mockRestore()
        f.releaseChild.resolve(); await child.done
        await new Promise(resolve => setTimeout(resolve, 10))
        expect(f.background).toEqual([])
        expect(f.requests).toEqual([])
        expect((await f.session.chat('continue explicitly', signal())).content).toBe('Main reviewed finding 42')
      } finally { await f.cleanup() }
    })

  it('does not reuse an already consumed report to restart a second stalled turn', async () => {
    const f = fixture({ stallAfterReport: true })
    try {
      const child = f.session.startAgent({ name: 'explorer', task: 'child task' })
      await f.childEntered.promise
      f.releaseChild.resolve(); await child.done
      await vi.waitFor(() => expect(f.background).toEqual([true, false]))
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(f.background).toEqual([true, false])
      expect(f.requests).toHaveLength(10)
      expect((await f.store.load(f.session.id)).messages.filter(message => message.role === 'user' && message.content.includes('[Subagent report]'))).toHaveLength(1)
    } finally { await f.cleanup() }
  })

  it('hands a model-spawned worker report to the next model step after a paired tool result', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'background-native-spawn-'))
    writeFileSync(join(dir, 'target.ts'), 'export const answer = 42\n')
    const childEntered = deferred(), releaseChild = deferred()
    const requests: ModelRequest[] = []
    const store = new JsonlSessionStore(join(dir, 'sessions'))
    let session: Session
    const provider: ProviderAdapter = { async *stream(request) {
    const control = lifecycleControlEvents(request); if (control) { yield* control; return }

      if (request.messages.some(message => message.role === 'user' && message.content.includes('Goal: inspect answer'))) {
        childEntered.resolve()
        await releaseChild.promise
        yield { type: 'text-delta', text: 'Worker found answer 42 in target.ts' }
      } else {
        requests.push(structuredClone(request))
        if (requests.length === 1) {
          yield { type: 'tool-call-delta', id: 'spawn', name: 'spawn_agent', argumentsDelta: JSON.stringify({ type: 'explorer', task: 'inspect answer' }) }
        } else if (requests.length === 2) {
          await childEntered.promise
          releaseChild.resolve()
          await session.listSubagents()[0].done
          yield { type: 'tool-call-delta', id: 'read', name: 'read_file', argumentsDelta: JSON.stringify({ path: 'target.ts' }) }
        } else {
          yield { type: 'text-delta', text: 'Main integrated worker finding 42' }
        }
      }
      yield { type: 'end' }
    } }
    session = new Session({ providerRetry: false, provider, workspaceRoot: dir, store, model: 'fake', onEvent: () => {} })
    session.approvals.onChange(() => session.approvals.answer(true))
    try {
      expect(await session.chat('Delegate discovery and implement using its findings', signal()))
        .toMatchObject({ content: 'Main integrated worker finding 42', stopReason: 'completed', toolCallCount: 2 })
      expect(session.listSubagents()[0]).toMatchObject({ status: 'completed', pid: expect.any(Number) })
      const messages = requests[2].messages
      expect(messages.at(-1)?.content).toContain('Worker found answer 42 in target.ts')
      expect(messages.at(-2)).toMatchObject({ role: 'tool', toolCallId: 'read', toolSuccess: true })
      expect(requests.flatMap(request => request.messages.some(m => m.content.includes('[Subagent report]')) ? [request] : [])).toHaveLength(1)
      expect((await store.load(session.id)).messages.filter(m => m.role === 'assistant' && !m.internal).at(-1)?.content).toBe('Main integrated worker finding 42')
    } finally { releaseChild.resolve(); await session.close(); rmSync(dir, { recursive: true, force: true }) }
  })

  it('preserves raw main goals when a long report is delivered during the preceding turn', async () => {
    const queries: string[] = []
    const f = fixture({ blockMain: true, longReport: true, retrievalQueries: queries })
    try {
      const main = f.session.chat('original account goal', signal())
      await f.mainEntered.promise
      const child = f.session.startAgent({ name: 'explorer', task: 'child task' })
      await f.childEntered.promise
      f.releaseChild.resolve(); await child.done
      f.releaseMain.resolve(); await main
      await f.session.chat('find validateBalance', signal())
      expect(f.requests[1].messages.filter(m => m.role === 'user' && !m.content.startsWith('[Loop phase:')).at(-1)?.content).toContain('[Subagent report]')
      const user = f.requests.at(-1)!.messages.filter(message => message.role === 'user' && !message.content.startsWith('[Loop phase:')).at(-1)!
      expect(user.content).toBe('find validateBalance')
      expect(queries.at(-1)).toBe('find validateBalance')
    } finally { await f.cleanup() }
  })

  it('keeps main available while child runs, then automatically reviews its report exactly once', async () => {
    const queries: string[] = []
    const f = fixture({ retrievalQueries: queries })
    try {
      await f.session.start()
      const child = f.session.startAgent({ name: 'explorer', task: 'child task' })
      await f.childEntered.promise
      expect(f.session.isRunning()).toBe(false)
      expect((await f.session.chat('hello main', signal())).content).toBe('Main is available')
      expect(child.status).toBe('running')
      f.releaseChild.resolve()
      await child.done
      await vi.waitFor(() => expect(f.background).toEqual([true, false]))
      expect(queries.at(-1)).toBe('hello main')
      expect(f.requests).toHaveLength(2)
      const report = f.requests[1].messages.filter(m => m.role === 'user' && !m.content.startsWith('[Loop phase:')).at(-1)!
      expect(report.role).toBe('user')
      expect(report.content).toContain('[Subagent report]')
      expect(report.content).toContain(child.id)
      expect(report.content).toContain('Child verified finding 42')
      expect(report.content).toContain('Test evidence')
      const saved = await f.store.load(f.session.id)
      expect(saved.messages.filter(message => message.content.includes('[Subagent report]'))).toHaveLength(1)
      expect(saved.messages.filter(m => m.role === 'assistant' && !m.internal).at(-1)?.content).toBe('Main reviewed finding 42')
    } finally { await f.cleanup() }
  })

  it('delivers reports after the active provider response without starting a separate main turn', async () => {
    const f = fixture({ blockMain: true })
    try {
      const main = f.session.chat('keep working', signal())
      await f.mainEntered.promise
      const child = f.session.startAgent({ name: 'explorer', task: 'child task' })
      await f.childEntered.promise
      f.releaseChild.resolve(); await child.done
      expect(f.requests).toHaveLength(1)
      expect(f.requests[0].messages.some(message => message.content.includes('[Subagent report]'))).toBe(false)
      f.releaseMain.resolve(); await main
      expect(f.background).toEqual([])
      expect(f.requests).toHaveLength(2)
    } finally { await f.cleanup() }
  })

  it('does not launch a main continuation on cancellation or shutdown', async () => {
    const f = fixture()
    try {
      const child = f.session.startAgent({ name: 'explorer', task: 'child task' })
      await f.childEntered.promise
      f.session.cancelSubagent(child.id)
      await child.done
      await f.session.close()
      expect(f.background).toEqual([])
      expect(f.requests).toEqual([])
    } finally { await f.cleanup() }
  })

  it('retains failed main report requests for explicit retry without resubmitting child work', async () => {
    const f = fixture({ failSummary: true })
    try {
      const child = f.session.startAgent({ name: 'explorer', task: 'child task' })
      await f.childEntered.promise
      f.releaseChild.resolve(); await child.done
      await vi.waitFor(() => expect(f.background).toEqual([true, false]))
      expect(f.session.canRetry).toBe(true)
      expect(f.session.listSubagents()).toHaveLength(1)
      expect(f.requests).toHaveLength(1)
    } finally { await f.cleanup() }
  })

  it('preserves a retryable main request when another child is launched after the error', async () => {
    const f = fixture({ failSummary: true })
    try {
      const first = f.session.startAgent({ name: 'explorer', task: 'child task' })
      await f.childEntered.promise
      f.releaseChild.resolve(); await first.done
      await vi.waitFor(() => expect(f.background).toEqual([true, false]))
      const second = f.session.startAgent({ name: 'reviewer', task: 'child task' })
      await second.done
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(f.requests).toHaveLength(1)
      expect(f.session.canRetry).toBe(true)
    } finally { await f.cleanup() }
  })

  it('coalesces several child completions into the next step of an active main turn', async () => {
    const f = fixture({ blockMain: true })
    try {
      const main = f.session.chat('main task', signal())
      await f.mainEntered.promise
      const first = f.session.startAgent({ name: 'explorer', task: 'child task' })
      const second = f.session.startAgent({ name: 'reviewer', task: 'child task' })
      await f.childEntered.promise
      f.releaseChild.resolve(); await Promise.all([first.done, second.done])
      expect(f.background).toEqual([])
      f.releaseMain.resolve(); await main
      expect(f.background).toEqual([])
      expect(f.requests).toHaveLength(2)
      const report = f.requests[1].messages.filter(m => m.role === 'user' && !m.content.startsWith('[Loop phase:')).at(-1)!.content
      expect(report.split('[Subagent report]')).toHaveLength(3)
      expect(report).toContain(first.id)
      expect(report).toContain(second.id)
    } finally { await f.cleanup() }
  })

  it('discards pending reports when resetting rather than leaking them into the new session', async () => {
    const f = fixture()
    try {
      const child = f.session.startAgent({ name: 'explorer', task: 'child task' })
      await f.childEntered.promise
      f.releaseChild.resolve(); await child.done
      await f.session.reset()
      expect(f.session.listSubagents()).toEqual([])
      expect(f.session.getSubagent(child.id)).toBeUndefined()
      expect(f.background).toEqual([])
      await f.session.chat('fresh', signal())
      expect(f.requests).toHaveLength(1)
      expect(f.requests[0].messages.some(message => message.content.includes('[Subagent report]'))).toBe(false)
    } finally { await f.cleanup() }
  })

  it.each(['reset', 'resume'] as const)('restores automatic report delivery in a fresh %s boundary after a provider error', async boundary => {
    const f = fixture({ failSummary: true })
    try {
      await f.session.start()
      const first = f.session.startAgent({ name: 'explorer', task: 'child task' })
      await f.childEntered.promise
      f.releaseChild.resolve(); await first.done
      await vi.waitFor(() => expect(f.background).toEqual([true, false]))
      if (boundary === 'reset') await f.session.reset()
      else await f.session.resume(f.session.id)
      const second = f.session.startAgent({ name: 'reviewer', task: 'child task' })
      await second.done
      await new Promise(resolve => setTimeout(resolve, 0))
      await vi.waitFor(() => expect(f.background).toEqual([true, false, true, false]))
      expect(f.requests).toHaveLength(2)
    } finally { await f.cleanup() }
  })

  it('keeps the awaited headless runAgent API from starting an extra main response', async () => {
    const f = fixture()
    try {
      const result = f.session.runAgent('explorer', 'child task')
      await f.childEntered.promise
      f.releaseChild.resolve()
      expect((await result).content).toBe('Child verified finding 42')
      await f.session.close()
      expect(f.background).toEqual([])
      expect(f.requests).toEqual([])
    } finally { await f.cleanup() }
  })
})
