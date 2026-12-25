import { describe, it, expect } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { ContextEngine } from '../context/engine.js'
import { FILE_EDIT_MESSAGES } from '../messages/tools.js'
import { ToolBatchRunner, type ToolBatch } from './tool-batch.js'
import { MessageHistory } from './message-history.js'
import { createInitialLoopState, type LoopStopReason } from './loop-state.js'
import { resolveLimits } from './loop-guard.js'
import { ToolRegistry, type ToolDefinition } from '../tools/registry.js'
import { fileTools } from '../tools/file-tools.js'
import { shellTools } from '../tools/shell.js'
import type { ToolCall } from '../contracts/model.js'
import type { AgentEvent } from './events.js'
import type { ToolOutcome } from './types.js'

const read = (name: string): ToolDefinition => ({ name, description: name, inputSchema: { type: 'object' }, effect: 'read', paths: input => [String((input as { path?: string }).path ?? '')], async execute() { return { ok: true, output: '' } } })
const write = (name: string): ToolDefinition => ({ ...read(name), effect: 'write' })
const call = (id: string, name: string, args: Record<string, unknown> = {}): ToolCall => ({ id, name, arguments: args })

function setup(options: { tools?: ToolDefinition[]; dispatch?: (call: ToolCall) => Promise<ToolOutcome>; contextEngine?: { recordReadResult(path: string, output: string): void; markStale(path: string): void } } = {}) {
  const registry = new ToolRegistry()
  for (const tool of options.tools ?? [read('read_file'), read('grep'), write('write_file')]) registry.register(tool)
  const history = new MessageHistory('system')
  const events: AgentEvent[] = []
  const observed: string[] = []
  const runner = new ToolBatchRunner({
    registry, history,
    dispatch: options.dispatch ?? (async c => ({ success: true, content: `ok ${c.id}` })),
    options: { onEvent: event => events.push(event), contextEngine: options.contextEngine as never },
  })
  const batch = (overrides: Partial<ToolBatch> = {}): ToolBatch => ({
    state: createInitialLoopState(), limits: resolveLimits({}), progress: { observe: c => { observed.push(c.id) } },
    signal: new AbortController().signal, timedOut: () => false, check: () => undefined, announce: false, ...overrides,
  })
  return { runner, history, events, observed, batch }
}

const toolMessages = (history: MessageHistory) => history.body().filter(m => m.role === 'tool').map(m => m.role === 'tool' ? [m.toolCallId, m.content] : [])

describe('ToolBatchRunner', () => {
  it('runs consecutive read calls together and commits results in model order', async () => {
    let active = 0, peak = 0
    const { runner, history, batch } = setup({ dispatch: async c => {
      active++; peak = Math.max(peak, active)
      await new Promise(resolve => setTimeout(resolve, c.id === 'a' ? 20 : 1))
      active--
      return { success: true, content: c.id }
    } })
    const state = createInitialLoopState()
    expect(await runner.run(batch({ state }), [call('a', 'read_file'), call('b', 'grep'), call('c', 'write_file')])).toBeUndefined()
    expect(peak).toBe(2)
    expect(toolMessages(history)).toEqual([['a', 'a'], ['b', 'b'], ['c', 'c']])
    expect(state.toolCallCount).toBe(3)
  })

  it('puts the images of a batch in one message after every tool result', async () => {
    const image = (name: string) => ({ sha256: 'a'.repeat(64), mediaType: 'image/png' as const, width: 1440, height: 900, bytes: 1, name })
    const { runner, history, events, batch } = setup({ dispatch: async c => ({ success: true, content: c.id,
      ...(c.id !== 'b' && { images: [image(`${c.id}.png`)] }) }) })
    await runner.run(batch(), [call('a', 'read_file'), call('b', 'grep'), call('c', 'mcp__s__shot')])
    const body = history.body()
    expect(body.map(m => m.role)).toEqual(['tool', 'tool', 'tool', 'user'])
    expect(body[3]).toMatchObject({ internal: true, retrievalQuery: '', images: [{ name: 'a.png' }, { name: 'c.png' }] })
    expect(body[3].content).toContain('Image 1: a.png (1440×900 PNG)\nImage 2: c.png (1440×900 PNG)')
    expect(events.filter(e => e.type === 'image-attached')).toEqual([
      { type: 'image-attached', name: 'a.png', width: 1440, height: 900, tokens: 1728, source: 'tool' },
      { type: 'image-attached', name: 'c.png', width: 1440, height: 900, tokens: 1728, source: 'mcp' }])
  })

  it('keeps images after all results when the batch is stopped part way', async () => {
    let checks = 0
    const { runner, history, batch } = setup({ dispatch: async c => ({ success: true, content: c.id,
      images: [{ sha256: 'a'.repeat(64), mediaType: 'image/png', width: 1, height: 1, bytes: 1, name: 'a.png' }] }) })
    await runner.run(batch({ check: () => ++checks > 1 ? 'aborted' : undefined }), [call('a', 'write_file'), call('b', 'write_file')])
    expect(history.body().map(m => m.role)).toEqual(['tool', 'tool', 'user'])
    expect(history.hasUnpairedToolCalls()).toBe(false)
  })

  it('pairs calls that were never executed with the stop reason', async () => {
    let checks = 0
    const { runner, history, batch } = setup()
    const reason = await runner.run(batch({ check: (): LoopStopReason | undefined => ++checks > 1 ? 'max_tool_calls' : undefined }), [call('a', 'write_file'), call('b', 'write_file')])
    expect(reason).toBe('max_tool_calls')
    expect(toolMessages(history)).toEqual([['a', 'ok a'], ['b', 'Tool not executed: max_tool_calls']])
  })

  it('stops after the consecutive error limit', async () => {
    const { runner, batch } = setup({ dispatch: async () => ({ success: false, content: 'failed' }) })
    const state = createInitialLoopState()
    const reason = await runner.run(batch({ state, limits: resolveLimits({ maxConsecutiveErrors: 2 }) }), [call('a', 'write_file'), call('b', 'write_file'), call('c', 'write_file')])
    expect(reason).toBe('max_consecutive_errors')
    expect(state.consecutiveErrors).toBe(2)
  })

  it('pairs a call rejected by recovery without dispatching it', async () => {
    const dispatched: string[] = []
    const { runner, history, batch } = setup({ dispatch: async c => { dispatched.push(c.id); return { success: true, content: 'ran' } } })
    await runner.run(batch({ reject: c => c.id === 'a' ? { success: false, content: 'withdrawn' } : undefined }), [call('a', 'write_file'), call('b', 'write_file')])
    expect(dispatched).toEqual(['b'])
    expect(toolMessages(history)).toEqual([['a', 'withdrawn'], ['b', 'ran']])
  })

  it('records reads and marks written paths stale, but not replayed or known-failed results', async () => {
    const reads: string[] = [], stale: string[] = []
    const outcomes: Record<string, ToolOutcome> = {
      r: { success: true, content: 'body' }, w: { success: true, content: 'ok' },
      replay: { success: true, content: 'old', replayed: true }, denied: { success: false, content: 'denied' },
    }
    const { runner, batch } = setup({ dispatch: async c => outcomes[c.id], contextEngine: { recordReadResult: path => reads.push(path), markStale: path => stale.push(path) } })
    await runner.run(batch(), [call('r', 'read_file', { path: 'a.ts' }), call('w', 'write_file', { path: 'b.ts' }), call('replay', 'write_file', { path: 'c.ts' }), call('denied', 'write_file', { path: 'd.ts' })])
    expect(reads).toEqual(['a.ts'])
    expect(stale).toEqual(['b.ts'])
  })

  it('reports an interrupted call as completion unknown when the run is aborted', async () => {
    const controller = new AbortController()
    const { runner, history, batch } = setup({ dispatch: () => { controller.abort(); return new Promise(() => {}) } })
    const reason = await runner.run(batch({ signal: controller.signal, check: () => controller.signal.aborted ? 'aborted' : undefined }), [call('a', 'write_file'), call('b', 'write_file')])
    expect(reason).toBe('aborted')
    const [first, second] = history.body()
    expect(first).toMatchObject({ toolCallId: 'a', toolCompletionUnknown: true })
    expect(second).toMatchObject({ toolCallId: 'b', content: 'Tool not executed: aborted' })
  })

  it('announces calls only when the model gave no text', async () => {
    const quiet = setup()
    await quiet.runner.run(quiet.batch({ announce: true }), [call('a', 'read_file')])
    expect(quiet.events.some(e => e.type === 'progress')).toBe(true)
    const silent = setup()
    await silent.runner.run(silent.batch({ announce: false }), [call('a', 'read_file')])
    expect(silent.events.some(e => e.type === 'progress')).toBe(false)
  })
})

it('records an edit that reports its new hash as current content instead of stale', async () => {
  const root = mkdtempSync(join(tmpdir(), 'batch-ctx-'))
  try {
    const engine = new ContextEngine(root)
    const hash = 'c'.repeat(64)
    const outcomes: Record<string, ToolOutcome> = {
      edit: { success: true, content: FILE_EDIT_MESSAGES.replacedText('a.ts', hash) },
      blind: { success: true, content: 'ok' },
    }
    const { runner, batch } = setup({ dispatch: async c => outcomes[c.id], contextEngine: engine as never })
    await runner.run(batch(), [call('edit', 'write_file', { path: 'a.ts' }), call('blind', 'write_file', { path: 'b.ts' })])
    expect(engine.readRecords()).toEqual([{ path: 'a.ts', sha256: hash, range: undefined }])
    expect(engine.staleFiles()).toEqual(['b.ts'])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('leaves nothing stale after a shell command that changed no file and after a deletion', async () => {
  const root = mkdtempSync(join(tmpdir(), 'batch-ctx-'))
  try {
    const engine = new ContextEngine(root)
    const { runner, batch } = setup({ tools: [...shellTools, ...fileTools], dispatch: async () => ({ success: true, content: 'ok' }), contextEngine: engine as never })
    await runner.run(batch(), [call('sh', 'run_command', { command: 'npm test' }), call('rm', 'delete_file', { path: 'gone.ts' })])
    expect(engine.staleFiles()).toEqual([])
    expect(await engine.formatHint()).toBe('')
  } finally { rmSync(root, { recursive: true, force: true }) }
})
