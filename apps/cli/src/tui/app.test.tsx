import { lifecycleControlEvents } from '@turnweave/coding/test-utils/lifecycle.test-support.js'
import { PassThrough } from 'node:stream'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'ink'
import { App } from './app.js'
import { createMouseStdin } from './mouse.js'
import { Session } from '@turnweave/coding/session/session.js'
import { JsonlSessionStore } from '@turnweave/coding/sessions/store.js'
import type { ModelRequest, ProviderAdapter } from '@turnweave/coding/contracts/model.js'
import type { AgentEvent } from '@turnweave/coding/agent/events.js'
import { ProviderError } from '@turnweave/coding/contracts/model.js'
import { startMockOllama } from '@turnweave/coding/providers/ollama.test-support.js'

const cleanups: Array<() => Promise<void>> = []
beforeEach(() => { vi.stubEnv('TERM', 'xterm-256color'); vi.stubEnv('INK_SCREEN_READER', 'false') })
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.unstubAllEnvs() })

async function mountApp(options: { columns?: number; provider?: ProviderAdapter; onboarding?: boolean; subagents?: boolean; fullscreen?: boolean } = {}) {
  const ollama = await startMockOllama()
  cleanups.push(() => ollama.close())
  const root = mkdtempSync(join(tmpdir(), 'tui-app-'))
  const requests: ModelRequest[] = []
  let emit: (event: AgentEvent) => void = () => undefined
  const session = new Session({ providerRetry: false, workspaceRoot: root, model: 'fake', subagents: options.subagents ?? false,
    store: new JsonlSessionStore(join(root, 'sessions')),
    entries: [{ id: 'ollama', type: 'ollama', endpoint: ollama.endpoint, model: 'fake' }], activeId: 'ollama',
    provider: options.provider ?? { async *stream(request) {
    const control = lifecycleControlEvents(request); if (control) { yield* control; return }
 requests.push(structuredClone(request)); yield { type: 'text-delta', text: 'reply' }; yield { type: 'end' } } },
    onEvent: event => emit(event),
  })
  // UI state is explicit: a clean CI home must not open onboarding in chat tests.
  vi.spyOn(session, 'needsOnboarding', 'get').mockReturnValue(options.onboarding ?? false)
  const stdout = Object.assign(new PassThrough(), { columns: options.columns ?? 80, rows: 30, isTTY: true })
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => undefined, ref: () => undefined, unref: () => undefined })
  let frame = ''
  stdout.on('data', chunk => { const text = String(chunk).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ''); if (text.trim()) frame = text.replace(/\n$/, '').split('\n').slice(-stdout.rows).join('\n') })
  const mouse = options.fullscreen ? createMouseStdin(stdin as unknown as NodeJS.ReadStream) : undefined
  const ui = render(<App fullscreen={options.fullscreen} mouse={mouse} createSession={handler => { emit = handler; return session }} />, { stdin: mouse?.stdin ?? stdin, stdout, debug: true, patchConsole: false, exitOnCtrlC: false })
  let exited = false
  void ui.waitUntilExit().then(() => { exited = true })
  cleanups.push(async () => { ui.unmount(); await session.close(); rmSync(root, { recursive: true, force: true }) })
  const wait = async () => { await ui.waitUntilRenderFlush(); await new Promise(resolve => setTimeout(resolve, 5)) }
  await wait()
  return { session, requests, root, frame: () => frame, exited: () => exited, async key(text: string) { stdin.write(text); if (text === '\x1b') await new Promise(resolve => setTimeout(resolve, 80)); await wait() }, emit }
}

describe('App keyboard flows', () => {
  it('cancels background children with Ctrl+C while keeping main chat open', async () => {
    let childStarted = false
    const app = await mountApp({ subagents: true, provider: { async *stream(request, signal) {
    const control = lifecycleControlEvents(request); if (control) { yield* control; return }

      if (request.messages.some(m => m.role === 'user' && m.content.includes('Goal: background task'))) {
        childStarted = true
        if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      } else if (!request.messages.some(m => m.role === 'tool')) {
        yield { type: 'tool-call-delta', id: 'background', name: 'spawn_agent', argumentsDelta: '{"type":"explorer","task":"background task"}' }
      } else yield { type: 'text-delta', text: 'main ready' }
      yield { type: 'end' }
    } } })
    try {
      await app.key('start background'); await app.key('\r')
      await vi.waitFor(() => expect(app.frame()).toContain('Approval required'))
      await app.key('y')
      await vi.waitFor(() => expect(childStarted).toBe(true))
      await vi.waitFor(() => expect(app.session.isRunning()).toBe(false))
      await app.key('\x03')
      await vi.waitFor(() => expect(app.session.listSubagents()[0].status).toBe('cancelled'))
      await app.key('still open'); await app.key('\r')
      await vi.waitFor(() => expect(app.frame()).toContain('still open'))
      expect(app.frame()).toContain('main ready')
      expect(app.exited()).toBe(false)
    } finally { app.session.approvals.answer(false); for (const child of app.session.listSubagents()) app.session.cancelSubagent(child.id) }
  })

  it('keeps a busy prompt as a draft and sends it only after another Enter', async () => {
    const requests: ModelRequest[] = []
    let release!: () => void
    const app = await mountApp({ provider: { async *stream(request) {
    const control = lifecycleControlEvents(request); if (control) { yield* control; return }

      requests.push(structuredClone(request))
      if (requests.length === 1) await new Promise<void>(resolve => { release = resolve })
      yield { type: 'text-delta', text: 'done' }; yield { type: 'end' }
    } } })
    try {
      await app.key('first'); await app.key('\r')
      await app.key('draft while busy'); await app.key('\r')
      expect(app.frame()).toContain('Main is running · draft preserved')
      expect(app.frame()).toContain('draft while busy')
      expect(app.frame()).not.toContain('Hàng đợi:')
      await vi.waitFor(() => expect(release).toBeTypeOf('function'))
      release()
      await vi.waitFor(() => expect(app.session.isRunning()).toBe(false))
      expect(requests).toHaveLength(1)
      await app.key('\r')
      await vi.waitFor(() => expect(requests).toHaveLength(2))
      expect(requests[1].messages.filter(m => m.role === 'user' && !m.content.startsWith('[Loop phase:')).at(-1)?.content).toBe('draft while busy')
    } finally { release?.() }
  })

  it('opens the latest tool output with + while main is streaming', async () => {
    let release!: () => void
    const app = await mountApp({ provider: { async *stream(request) {
      const control = lifecycleControlEvents(request); if (control) { yield* control; return }
      await new Promise<void>(resolve => { release = resolve })
      yield { type: 'text-delta', text: 'done' }; yield { type: 'end' }
    } } })
    const outputs = vi.spyOn(app.session, 'toolOutputs').mockReturnValue([{ id: 'busy-output', name: 'read_file', ok: true, output: 'BUSY ROW' }])
    try {
      await app.key('first'); await app.key('\r')
      await vi.waitFor(() => expect(release).toBeTypeOf('function'))
      await app.key('+')
      expect(app.frame()).toContain('Output · read_file')
      expect(app.frame()).toContain('BUSY ROW')
      await app.key('\x1b')
      expect(app.frame()).not.toContain('Output · read_file')
      expect(app.session.isRunning()).toBe(true)
    } finally { release?.(); outputs.mockRestore() }
  })

  it.each(['@explorer ', '@agent explorer '])('shows feedback and starts no child when an @ mention has no task: %s', async input => {
    const app = await mountApp({ subagents: true })
    await app.key(input); await app.key('\r')

    expect(app.frame()).toMatch(/task/i)
    expect(app.session.listSubagents()).toHaveLength(0)
  })

  it('shows the registry error for an unknown slash command without sending chat', async () => {
    const app = await mountApp()
    await app.key('/not-a-real-command'); await app.key('\r')

    expect(app.frame()).toContain('Unknown command: /not-a-real-command')
    expect(app.requests).toHaveLength(0)
  })

  it('sends a message that starts with the absolute path of an image, as dropped into the terminal', async () => {
    const app = await mountApp()
    const root = mkdtempSync(join(tmpdir(), 'dropped-'))
    cleanups.push(async () => { rmSync(root, { recursive: true, force: true }) })
    const path = join(root, 'shot.png')
    writeFileSync(path, 'x')
    await app.key(`${path} what is wrong here?`); await app.key('\r')

    await vi.waitFor(() => expect(app.requests.length).toBeGreaterThan(0))
    expect(app.frame()).not.toContain('Unknown command')
  })

  it('starts a child immediately while main is running', async () => {
    let release!: () => void
    const requests: ModelRequest[] = []
    const app = await mountApp({ subagents: true, provider: { async *stream(request, signal) {
    const control = lifecycleControlEvents(request); if (control) { yield* control; return }

      requests.push(structuredClone(request))
      if (request.messages.some(m => m.role === 'user' && m.content === 'main first')) await new Promise<void>(resolve => { release = resolve })
      else if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      yield { type: 'text-delta', text: 'main done' }; yield { type: 'end' }
    } } })
    try {
      await app.key('main first'); await app.key('\r')
      await vi.waitFor(() => expect(requests).toHaveLength(1))
      await app.key('@explorer child-task'); await app.key('\r')
      await vi.waitFor(() => expect(app.session.listSubagents()).toHaveLength(1))
      await vi.waitFor(() => expect(requests).toHaveLength(2))
      expect(app.session.isRunning()).toBe(true)
      expect(app.frame()).not.toContain('Hàng đợi:')
      expect(app.session.listSubagents()[0].pid).not.toBe(process.pid)
    } finally { for (const child of app.session.listSubagents()) app.session.cancelSubagent(child.id); release?.() }
  })

  it('lists built-in agents for @ completion and inserts the selected name', async () => {
    const app = await mountApp({ subagents: true })
    await app.key('@')
    expect(app.frame()).toContain('@explorer')
    expect(app.frame()).toContain('@implementer')
    await app.key('impl')
    expect(app.frame()).toContain('@implementer')
    await app.key('\t')
    expect(app.frame()).toContain('@implementer ')
  })

  it('accepts a main prompt while a child keeps running independently', async () => {
    const requests: ModelRequest[] = []
    const app = await mountApp({ subagents: true, provider: { async *stream(request, signal) {
    const control = lifecycleControlEvents(request); if (control) { yield* control; return }

      requests.push(structuredClone(request))
      const child = request.messages.some(m => m.role === 'user' && m.content.includes('Goal: child-task'))
      if (child && !signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      yield { type: 'text-delta', text: child ? 'CHILD_ONLY' : 'MAIN_ONLY' }; yield { type: 'end' }
    } } })
    try {
      await app.key('@explorer child-task'); await app.key('\r')
      await vi.waitFor(() => expect(requests).toHaveLength(1))
      expect(app.session.isRunning()).toBe(false)
      await app.key('main-next'); await app.key('\r')
      await vi.waitFor(() => expect(requests).toHaveLength(2))
      await vi.waitFor(() => expect(app.frame()).toContain('MAIN_ONLY'))
      expect(app.session.listSubagents()[0].status).toBe('running')
      expect(app.frame()).not.toContain('CHILD_ONLY')
      expect(requests[1].messages.map(m => m.content).join('\n')).not.toContain('CHILD_ONLY')
    } finally { for (const child of app.session.listSubagents()) app.session.cancelSubagent(child.id) }
  })

  it('opens live child detail while main runs and Esc returns with the draft intact', async () => {
    const app = await mountApp({ provider: { async *stream(_request, signal) {
    const control = lifecycleControlEvents(_request); if (control) { yield* control; return }

      yield { type: 'text-delta', text: 'MAIN_STREAM_PRIVATE' }
      if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      yield { type: 'end' }
    } } })
    await app.key('main prompt'); await app.key('\r')
    await app.key('preserved draft')
    app.emit({ type: 'subagent-event', childId: 'child-one', agentType: 'explorer', task: 'find files', status: 'running', pid: 4567, event: { type: 'text-delta', text: 'CHILD_PRIVATE_REPLY' } })
    await app.key('\x02')
    expect(app.frame()).toContain('Subagent · select to view log')
    await app.key('\r')
    expect(app.frame()).toContain('Main > explorer')
    expect(app.frame()).toContain('Main is running in the background')
    expect(app.frame()).toContain('CHILD_PRIVATE_REPLY')
    expect(app.frame()).not.toContain('MAIN_STREAM_PRIVATE')
    expect(app.frame()).not.toContain('main prompt')
    app.emit({ type: 'subagent-event', childId: 'child-one', agentType: 'explorer', task: 'find files', status: 'running', event: { type: 'text-delta', text: '\nLIVE_CHILD_UPDATE' } })
    await vi.waitFor(() => expect(app.frame()).toContain('LIVE_CHILD_UPDATE'))
    await app.key('\x1b')
    expect(app.session.isRunning()).toBe(true)
    expect(app.frame()).toContain('preserved draft')
    await app.key('\x03')
    await vi.waitFor(() => expect(app.session.isRunning()).toBe(false))
  })

  it('tails child logs and lets the reader pause scrolling before returning to live output', async () => {
    const app = await mountApp()
    const event = (text: string): AgentEvent => ({ type: 'subagent-event', childId: 'tail-child', agentType: 'explorer', task: 'long log', status: 'running', event: { type: 'text-delta', text } })
    app.emit(event(Array.from({ length: 60 }, (_, i) => `CHILD ROW ${i + 1}`).join('\n')))
    await app.key('\x02'); await app.key('\r')
    expect(app.frame()).toContain('CHILD ROW 60')
    expect(app.frame()).toContain('Following live')
    await app.key('\x1b[5~')
    expect(app.frame()).not.toContain('CHILD ROW 60')
    app.emit(event('\nCHILD ROW 61'))
    await app.key('')
    expect(app.frame()).not.toContain('CHILD ROW 61')
    await app.key('f')
    expect(app.frame()).toContain('CHILD ROW 61')
  })

  it('cancels only the selected child in detail while main keeps running', async () => {
    const app = await mountApp({ provider: { async *stream(_request, signal) {
    const control = lifecycleControlEvents(_request); if (control) { yield* control; return }

      if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      yield { type: 'end' }
    } } })
    const cancel = vi.spyOn(app.session, 'cancelSubagent')
    await app.key('main'); await app.key('\r')
    app.emit({ type: 'subagent-event', childId: 'selected-child', agentType: 'explorer', task: 'find files', status: 'running' })
    await app.key('\x02'); await app.key('\r'); await app.key('\x03')
    expect(cancel).toHaveBeenCalledExactlyOnceWith('selected-child')
    expect(app.session.isRunning()).toBe(true)
    await app.key('\x1b'); await app.key('\x03')
    await vi.waitFor(() => expect(app.session.isRunning()).toBe(false))
  })

  it('keeps an independent approval visible after the main turn finishes', async () => {
    let release!: () => void
    const app = await mountApp({ provider: { async *stream(loopRequest: Parameters<typeof lifecycleControlEvents>[0]) {
    const control = lifecycleControlEvents(loopRequest); if (control) { yield* control; return }

      await new Promise<void>(resolve => { release = resolve })
      yield { type: 'text-delta', text: 'main finished' }; yield { type: 'end' }
    } } })
    try {
      await app.key('main'); await app.key('\r')
      const approved = app.session.approvals.request({ id: 'child-approval', toolName: 'run_command', summary: 'child inspection' })
      await vi.waitFor(() => expect(release).toBeTypeOf('function'))
      release()
      await vi.waitFor(() => expect(app.session.isRunning()).toBe(false))
      expect(app.session.approvals.current()?.id).toBe('child-approval')
      expect(app.frame()).toContain('Approval required')
      await app.key('y')
      expect(await approved).toBe(true)
    } finally { release?.(); if (app.session.approvals.current()) app.session.approvals.cancel() }
  })

  it('keeps approval interactive and returns from child detail before rejecting it', async () => {
    const app = await mountApp()
    app.emit({ type: 'subagent-event', childId: 'approval-child', agentType: 'explorer', task: 'find files', status: 'running' })
    await app.key('draft'); await app.key('\x02'); await app.key('\r')
    const approved = app.session.approvals.request({ id: 'approval-one', toolName: 'run_command', summary: 'inspect workspace' })
    await app.key('')
    expect(app.frame()).toContain('Approval required')
    await app.key('\x1b')
    expect(app.session.approvals.current()?.id).toBe('approval-one')
    expect(app.frame()).toContain('draft')
    await app.key('y')
    expect(await approved).toBe(true)
  })

  it('denies an approval on Ctrl+C before treating it as child cancellation', async () => {
    const app = await mountApp()
    app.emit({ type: 'subagent-event', childId: 'approval-precedence-child', agentType: 'explorer', task: 'inspect files', status: 'running' })
    await app.key('\x02'); await app.key('\r')
    const cancelChild = vi.spyOn(app.session, 'cancelSubagent')
    const approval = app.session.approvals.request({ id: 'approval-precedence', toolName: 'run_command', summary: 'inspect workspace' })
    await app.key('')
    expect(app.frame()).toContain('Approval required')

    await app.key('\x03')

    expect(app.session.approvals.current()).toBeUndefined()
    expect(await approval).toBe(false)
    expect(cancelChild).not.toHaveBeenCalled()
    expect(app.exited()).toBe(false)
  })

  it('keeps an empty command-palette result from submitting and restores the draft on Escape', async () => {
    const app = await mountApp()
    await app.key('preserved draft')
    await app.key('\x10'); await app.key('no-command-matches-this-query')
    expect(app.frame()).toContain('No results.')

    await app.key('\r')

    expect(app.requests).toHaveLength(0)
    expect(app.frame()).toContain('Command palette')
    await app.key('\x1b')
    expect(app.frame()).toContain('preserved draft')
    expect(app.frame()).not.toContain('Command palette')
  })

  it('shows automatic main continuation while retaining a completed child detail and summary', async () => {
    let releaseChild!: () => void
    let autoStarted = false
    const app = await mountApp({ subagents: true, provider: { async *stream(request, signal) {
    const control = lifecycleControlEvents(request); if (control) { yield* control; return }

      const child = request.messages.some(m => m.role === 'user' && m.content.includes('Goal: report-task'))
      if (child) {
        await new Promise<void>(resolve => { releaseChild = resolve })
        yield { type: 'text-delta', text: 'CHILD_FINISHED_SUMMARY' }
      } else {
        autoStarted = true
        yield { type: 'text-delta', text: 'MAIN_AUTO_CONTINUATION' }
        if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      }
      yield { type: 'end' }
    } } })
    try {
      await app.key('@explorer report-task'); await app.key('\r')
      await vi.waitFor(() => expect(releaseChild).toBeTypeOf('function'))
      await app.key('retained draft'); await app.key('\x02'); await app.key('\r')
      expect(app.frame()).toContain('Workspace:')
      releaseChild()
      await vi.waitFor(() => expect(autoStarted).toBe(true))
      await vi.waitFor(() => expect(app.frame()).toContain('Main is running in the background'))
      expect(app.frame()).toContain('Summary: CHILD_FINISHED_SUMMARY')
      expect(app.frame()).not.toContain('MAIN_AUTO_CONTINUATION')
      await app.key('\x1b')
      expect(app.frame()).toContain('retained draft')
      expect(app.frame()).not.toContain('MAIN_AUTO_CONTINUATION') // Candidate remains buffered until both gates pass.
      await app.key('\x03')
      await vi.waitFor(() => expect(app.session.isRunning()).toBe(false))
      expect(app.exited()).toBe(false)
    } finally { releaseChild?.(); app.session.abortBackgroundRun(); for (const child of app.session.listSubagents()) app.session.cancelSubagent(child.id) }
  })

  it('uses a quiet screen-reader status and cancels a running turn without exiting', async () => {
    vi.stubEnv('INK_SCREEN_READER', 'true')
    const app = await mountApp({ provider: { async *stream(_request, signal) {
    const control = lifecycleControlEvents(_request); if (control) { yield* control; return }

      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      yield { type: 'end' }
    } } })
    await app.key('hi'); await app.key('\r')
    await vi.waitFor(() => expect(app.frame()).toContain('Processing request.'))
    expect(app.frame()).not.toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/u)
    await app.key('\x03')
    await vi.waitFor(() => expect(app.frame()).toContain('Turn cancelled'))
    expect(app.session.isRunning()).toBe(false)
  })
  it('shows first-run onboarding and restores normal keyboard input after Escape', async () => {
    const app = await mountApp({ onboarding: true })
    expect(app.frame()).toContain('Get started with keelson')
    expect(app.frame()).toContain('config init')
    await app.key('\x1b'); await app.key('hi'); await app.key('\r')
    await vi.waitFor(() => expect(app.requests).toHaveLength(1))
  })

  it('retries transient provider failure only after explicit Ctrl+R and backoff', async () => {
    const requests: ModelRequest[] = []
    const app = await mountApp({ provider: { async *stream(request) {
    const control = lifecycleControlEvents(request); if (control) { yield* control; return }

      requests.push(structuredClone(request))
      if (requests.length === 1) throw new ProviderError('unavailable', 'fixture offline', true)
      yield { type: 'text-delta', text: 'recovered' }; yield { type: 'end' }
    } } })
    await app.key('hi'); await app.key('\r')
    await vi.waitFor(() => expect(app.frame()).toContain('Provider error · unavailable'))
    expect(requests).toHaveLength(1)
    await app.key('\x12')
    expect(requests).toHaveLength(1)
    expect(app.frame()).toContain('Retry in')
    await vi.waitFor(() => expect(requests).toHaveLength(2), { timeout: 2500 })
    expect(requests[1].messages.filter(m => m.role === 'user' && m.content === 'hi')).toHaveLength(1)
    await vi.waitFor(() => expect(app.frame()).toContain('recovered'))
  })

  it.each([10, 40, 79])('keeps interactive layout within %i columns', async columns => {
    const app = await mountApp({ columns })
    await app.key('x'.repeat(100))
    expect(app.frame().split('\n').every(line => Array.from(line).length <= columns)).toBe(true)
    await app.key('\x1b'); await app.key('?')
    expect(app.frame().split('\n').every(line => Array.from(line).length <= columns)).toBe(true)
  })
  it('sends a plain command-like prompt and recalls it from empty-input history', async () => {
    const app = await mountApp()
    await app.key('reset'); await app.key('\r')
    await vi.waitFor(() => expect(app.requests).toHaveLength(1))
    expect(app.requests[0].messages.filter(m => m.role === 'user' && !m.content.startsWith('[Loop phase:')).at(-1)?.content).toBe('reset')
    await app.key('\x1b[A')
    expect(app.frame()).toContain('reset')
    expect(app.frame()).not.toContain('/reset')
  })

  it('preserves leading and trailing whitespace in pasted prompts', async () => {
    const app = await mountApp()
    await app.key('\x1b[200~  code\n    indented\n\x1b[201~'); await app.key('\r')
    await vi.waitFor(() => expect(app.requests).toHaveLength(1))
    expect(app.requests[0].messages.filter(m => m.role === 'user' && !m.content.startsWith('[Loop phase:')).at(-1)?.content).toBe('  code\n    indented\n')
  })

  it('keeps palette search separate from the draft and Esc restores the draft', async () => {
    const app = await mountApp()
    await app.key('bản nháp')
    await app.key('\x10'); await app.key('reset')
    expect(app.frame()).toContain('Command palette')
    expect(app.frame()).toContain('/reset')
    await app.key('\x1b')
    expect(app.frame()).toContain('bản nháp')
    expect(app.frame()).not.toContain('Command palette')
    await app.key('\r')
    await vi.waitFor(() => expect(app.requests).toHaveLength(1))
    expect(app.requests[0].messages.filter(m => m.role === 'user' && !m.content.startsWith('[Loop phase:')).at(-1)?.content).toBe('bản nháp')
  })

  it('opens help, provider, model and session pickers through real commands', async () => {
    const app = await mountApp()
    await app.key('/help'); await app.key('\r')
    expect(app.frame()).toContain('Help and shortcuts')
    await app.key('\x1b'); await app.key('/provider'); await app.key('\r')
    expect(app.frame()).toContain('Choose provider')
    await app.key('\x1b'); await app.key('/model'); await app.key('\r')
    await vi.waitFor(() => expect(app.frame()).toContain('Choose model'))
    await app.key('\x1b[B'); await app.key('\r')
    expect(app.session.model).toBe('second')
    await app.key('/resume'); await app.key('\r')
    await vi.waitFor(() => expect(app.frame()).toContain('Choose a session to resume'))
    await app.key('\x1b')
    expect(app.frame()).not.toContain('Choose a session to resume')
  })

  it.each(['reset', 'resume-command', 'resume-picker'])('removes old selectable child logs after successful %s', async transition => {
    const app = await mountApp()
    await app.key('main history retained'); await app.key('\r')
    await vi.waitFor(() => expect(app.requests).toHaveLength(1))
    app.emit({ type: 'subagent-event', childId: 'old-child', agentType: 'explorer', task: 'old child task', status: 'completed' })
    await app.key('\x02'); await app.key('\r')
    expect(app.frame()).toContain('Main > explorer')
    await app.key('\x1b')
    if (transition === 'reset') { await app.key('/reset'); await app.key('\r') }
    else if (transition === 'resume-command') { await app.key(`/resume ${app.session.id}`); await app.key('\r') }
    else {
      await app.key('/resume'); await app.key('\r')
      await vi.waitFor(() => expect(app.frame()).toContain('Choose a session to resume'))
      await app.key('\r')
    }
    await vi.waitFor(() => expect(app.frame()).not.toContain('Loading sessions'))
    await vi.waitFor(() => expect(app.frame()).not.toContain('Updating session'))
    expect(app.frame()).toContain('main history retained')
    await app.key('\x02')
    expect(app.frame()).toContain('No results.')
    await app.key('\r')
    expect(app.frame()).not.toContain('Main > explorer')
  })

  it('keeps existing child logs when a session transition fails', async () => {
    const app = await mountApp()
    app.emit({ type: 'subagent-event', childId: 'retained-child', agentType: 'explorer', task: 'retained child task', status: 'completed' })
    await app.key('/resume missing-session'); await app.key('\r')
    await vi.waitFor(() => expect(app.frame()).not.toContain('Updating session'))
    await app.key('\x02'); await app.key('\r')
    expect(app.frame()).toContain('Main > explorer')
    expect(app.frame()).toContain('retained child task')
  })

  it('opens and navigates output pages, searches, collapses and restores prompt focus', async () => {
    const app = await mountApp()
    app.emit({ type: 'tool-result', toolCallId: 'output-id', toolName: 'read_file', success: true, content: Array.from({ length: 45 }, (_, i) => `ROW ${i + 1}`).join('\n') })
    // Use the same session event path as a real tool so /output owns the output.
    const outputs = vi.spyOn(app.session, 'toolOutputs').mockReturnValue([{ id: 'output-id', name: 'read_file', ok: true, output: Array.from({ length: 45 }, (_, i) => `ROW ${i + 1}`).join('\n') }])
    await app.key('+')
    expect(app.frame()).toContain('Output · read_file')
    expect(app.frame()).toContain('ROW 1')
    await app.key('\r'); expect(app.frame()).toContain('Collapsed')
    await app.key('\r'); expect(app.frame()).toContain('ROW 1')
    await app.key('\x1b[6~')
    expect(app.frame()).toContain('Page 2/')
    await app.key('/'); await app.key('ROW 45'); await app.key('\r')
    expect(app.frame()).toContain('ROW 45')
    expect(app.frame()).toContain('Page 1/1')
    await app.key('\r'); expect(app.frame()).toContain('Collapsed')
    await app.key('\x1b'); await app.key('hi'); await app.key('\r')
    await vi.waitFor(() => expect(app.requests).toHaveLength(1))
    outputs.mockRestore()
  })

  it.each(['x', '界'])('reveals the end of a long native tool output line with End (%s)', async char => {
    let calls = 0
    const app = await mountApp({ columns: 40, provider: { async *stream(loopRequest: Parameters<typeof lifecycleControlEvents>[0]) {
    const control = lifecycleControlEvents(loopRequest); if (control) { yield* control; return }

      if (calls++ === 0) yield { type: 'tool-call-delta', id: 'read-long', name: 'read_file', argumentsDelta: '{"path":"long.txt"}' }
      else yield { type: 'text-delta', text: 'done' }
      yield { type: 'end' }
    } } })
    writeFileSync(join(app.root, 'long.txt'), char.repeat(100) + ' HIDDEN_END')
    await app.key('read'); await app.key('\r')
    await vi.waitFor(() => expect(app.session.toolOutputs()).toHaveLength(1))
    await vi.waitFor(() => expect(app.session.isRunning()).toBe(false))
    await app.key('/output'); await app.key('\r')
    expect(app.frame()).not.toContain('HIDDEN_END')
    await app.key('\x1b[F')
    expect(app.frame()).toContain('HIDDEN_END')
    await app.key('\x1b[H')
    expect(app.frame()).toContain('=== long.txt')
  })

  it('keeps focus locked while a selected session is loading', async () => {
    const app = await mountApp()
    let complete!: (value: string) => void
    vi.spyOn(app.session, 'resume').mockImplementation(() => new Promise(resolve => { complete = resolve }))
    await app.key('/resume'); await app.key('\r')
    await vi.waitFor(() => expect(app.frame()).toContain('Choose a session to resume'))
    await app.key('\r')
    expect(app.frame()).toContain('Loading sessions')
    await app.key('\x1b'); await app.key('new prompt'); await app.key('\r')
    expect(app.requests).toHaveLength(0)
    complete('resumed')
    await vi.waitFor(() => expect(app.frame()).not.toContain('Loading sessions'))
    await app.key('hi'); await app.key('\r')
    await vi.waitFor(() => expect(app.requests).toHaveLength(1))
  })

  it('pastes multiline text and moves the cursor without sending until Enter', async () => {
    const app = await mountApp()
    await app.key('\x1b[200~chào\r\nxy\x1b[201~')
    await app.key('\x1b[A'); await app.key('!'); await app.key('\n')
    expect(app.requests).toHaveLength(0)
    await app.key('\r')
    await vi.waitFor(() => expect(app.requests).toHaveLength(1))
    expect(app.requests[0].messages.filter(m => m.role === 'user' && !m.content.startsWith('[Loop phase:')).at(-1)?.content).toBe('ch!\nào\nxy')
  })
})

describe('fullscreen mouse', () => {
  const click = (row: number, column = 6) => `\x1b[<0;${column};${row + 1}M`
  const rowOf = (frame: string, text: string) => frame.split('\n').findIndex(line => line.includes(text))
  const emitTool = (app: Awaited<ReturnType<typeof mountApp>>, id: string, command: string, output: string) => {
    app.emit({ type: 'tool-call', call: { id, name: 'run_command', arguments: { command } } })
    app.emit({ type: 'tool-result', toolCallId: id, toolName: 'run_command', success: true, content: output })
  }

  it('expands and collapses a tool line in place when it is clicked', async () => {
    const app = await mountApp({ fullscreen: true })
    emitTool(app, 'shell-1', 'npm test -- --reporter=verbose', 'PASS one\nPASS two')
    await app.key('')
    expect(app.frame()).toContain('Bash(npm test -- --reporter=verbose)')
    expect(app.frame()).not.toContain('PASS two')
    await app.key(click(rowOf(app.frame(), 'Bash(')))
    expect(app.frame()).toContain('$ npm test -- --reporter=verbose')
    expect(app.frame()).toContain('PASS two')
    await app.key(click(rowOf(app.frame(), 'Bash(')))
    expect(app.frame()).not.toContain('PASS two')
    // A click is never typed into the prompt.
    expect(app.frame()).not.toContain('[<0;')
  })

  it('opens a finished tool while the turn is still streaming', async () => {
    let release!: () => void
    let calls = 0
    const app = await mountApp({ fullscreen: true, provider: { async *stream(request) {
      const control = lifecycleControlEvents(request); if (control) { yield* control; return }
      if (calls++ === 0) yield { type: 'tool-call-delta', id: 'read-busy', name: 'read_file', argumentsDelta: '{"path":"busy.txt"}' }
      else { await new Promise<void>(resolve => { release = resolve }); yield { type: 'text-delta', text: 'done' } }
      yield { type: 'end' }
    } } })
    writeFileSync(join(app.root, 'busy.txt'), 'BUSY CONTENT')
    try {
      await app.key('go'); await app.key('\r')
      await vi.waitFor(() => expect(release).toBeTypeOf('function'))
      await app.key('')
      await app.key(click(rowOf(app.frame(), 'Read(busy.txt)')))
      expect(app.frame()).toContain('BUSY CONTENT')
      expect(app.session.isRunning()).toBe(true)
    } finally { release?.() }
  })

  it('scrolls history with the wheel and returns to the latest lines', async () => {
    const app = await mountApp({ fullscreen: true })
    for (let i = 1; i <= 60; i++) app.emit({ type: 'progress', message: `HISTORY ${i}` })
    const lines = () => app.frame().split('\n').map(line => line.trim())
    await vi.waitFor(() => expect(lines()).toContain('HISTORY 60'))
    expect(lines()).not.toContain('HISTORY 1')
    for (let i = 0; i < 30; i++) await app.key('\x1b[<64;5;5M')
    await vi.waitFor(() => expect(lines()).toContain('HISTORY 1'))
    expect(lines()).not.toContain('HISTORY 60')
    expect(app.frame()).toContain('Viewing history')
    for (let i = 0; i < 30; i++) await app.key('\x1b[<65;5;5M')
    await vi.waitFor(() => expect(lines()).toContain('HISTORY 60'))
    expect(app.frame()).not.toContain('Viewing history')
    await app.key('\x1b[5~')
    await vi.waitFor(() => expect(lines()).not.toContain('HISTORY 60'))
    for (let i = 0; i < 3; i++) await app.key('\x1b[6~')
    await vi.waitFor(() => expect(lines()).toContain('HISTORY 60'))
    // New output while scrolled back does not yank the view; sending a prompt jumps to the latest.
    await app.key('\x1b[5~')
    app.emit({ type: 'progress', message: 'NEWEST' })
    await app.key('')
    expect(lines()).not.toContain('NEWEST')
    await app.key('hi'); await app.key('\r')
    await vi.waitFor(() => expect(lines()).toContain('NEWEST'))
  })
})

it('drops mouse reports outside fullscreen instead of typing them', async () => {
  const app = await mountApp()
  await app.key('\x1b[<0;5;5M'); await app.key('\x1b[<64;5;5M'); await app.key('ok')
  expect(app.frame()).toContain('ok')
  expect(app.frame()).not.toContain('[<')
})
