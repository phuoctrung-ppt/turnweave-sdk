import { WorkspaceEvidenceTracker } from '../workspace/evidence-tracker.js'
import { describe, it, expect } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { ToolRegistry, type ToolDefinition } from '../tools/registry.js'
import { PolicyEngine, type PermissionRules, type PolicyMode } from '../policy/engine.js'
import { ToolExecutor, type ExecutorTurn } from './tool-executor.js'
import type { AgentEvent } from './events.js'
import type { AgentOptions } from './types.js'
import { shellTools } from '../tools/shell.js'
import { TurnProgress } from './progress.js'

function fakeTurn(overrides: Partial<ExecutorTurn['progress']> = {}): ExecutorTurn {
  let revision = 0
  return {
    id: 'turn', requestId: 'request', state: { name: 'executing' }, workspace: undefined, generation: 1,
    controller: { recordMutation() { revision++ }, getRevision: () => revision, recordCheck() {}, recordObservation() {}, requiresStrictEvidence: () => true },
    progress: { reserveCheck: () => ({ kind: 'execute' }), recordCheckResult() {}, ...overrides },
  }
}

function setup(tools: ToolDefinition[], options: Partial<AgentOptions> = {}, mode: PolicyMode = 'normal', permissions?: PermissionRules, turn: ExecutorTurn | null = fakeTurn()) {
  const registry = new ToolRegistry()
  for (const tool of tools) registry.register(tool)
  const policy = new PolicyEngine({ mode, workspaceRoot: process.cwd(), permissions })
  const tracker = new WorkspaceEvidenceTracker(process.cwd())
  return new ToolExecutor({ registry, getPolicy: () => policy, options, sessionId: 'session', getTurn: () => turn ?? undefined, checkpoint: async () => {}, tracker: () => tracker })
}

const writeTool: ToolDefinition = { name: 'write_file', description: 'write', inputSchema: { type: 'object' }, effect: 'write', paths: input => [String((input as { path?: string }).path ?? 'x.txt')], async execute() { return { ok: true, output: 'written' } } }
const signal = () => new AbortController().signal

describe('ToolExecutor', () => {
  it('dispatches a successful tool', async () => {
    const executor = setup([{ name: 'echo', description: 'echo', inputSchema: { type: 'object' }, effect: 'read', async execute(input) { return { ok: true, output: String((input as { value: string }).value) } } }])
    const result = await executor.dispatch({ id: 'c1', name: 'echo', arguments: { value: 'hello' } }, signal())
    expect(result).toMatchObject({ success: true, content: 'hello' })
  })

  it('returns policy denial', async () => {
    const executor = setup([writeTool], {}, 'plan')
    const result = await executor.dispatch({ id: 'c2', name: 'write_file', arguments: {} }, signal())
    expect(result.success).toBe(false)
    expect(result.content).toContain('denied')
  })

  it('reports thrown tool failures', async () => {
    const executor = setup([{ name: 'boom', description: 'boom', inputSchema: { type: 'object' }, effect: 'read', async execute() { throw new Error('kaboom') } }])
    const result = await executor.dispatch({ id: 'c3', name: 'boom', arguments: {} }, signal())
    expect(result).toMatchObject({ success: false, content: expect.stringContaining('kaboom') })
  })

  it('marks aborted execution as unknown completion', async () => {
    const executor = setup([{ name: 'slow', description: 'slow', inputSchema: { type: 'object' }, effect: 'read', async execute() { return { ok: true, output: 'done' } } }])
    const controller = new AbortController()
    controller.abort()
    const result = await executor.dispatch({ id: 'c4', name: 'slow', arguments: {} }, controller.signal)
    expect(result).toMatchObject({ success: false, completionUnknown: true })
  })

  it('pairs an unrecognized tool without dispatching it', async () => {
    const executor = setup([])
    const result = await executor.dispatch({ id: 'c5', name: 'missing', arguments: {} }, signal())
    expect(result.success).toBe(false)
    expect(result.content).toContain('Tool not found')
  })

  it('refuses to run a tool when there is no active turn', async () => {
    let ran = false
    const executor = setup([{ ...writeTool, effect: 'read', async execute() { ran = true; return { ok: true, output: 'ran' } } }], {}, 'normal', undefined, null)
    const result = await executor.dispatch({ id: 'c6', name: 'write_file', arguments: {} }, signal())
    expect(result.success).toBe(false)
    expect(result.content).toContain('No active turn')
    expect(ran).toBe(false)
  })

  it('denies approval-required tools when no approver is wired', async () => {
    let ran = false
    const executor = setup([{ ...writeTool, async execute() { ran = true; return { ok: true, output: 'written' } } }])
    const result = await executor.dispatch({ id: 'c7', name: 'write_file', arguments: { path: 'x.txt' } }, signal())
    expect(result.success).toBe(false)
    expect(ran).toBe(false)
  })

  it('runs auto-approved edits without asking and reports the rule', async () => {
    const events: AgentEvent[] = []
    let asked = false
    const executor = setup([writeTool], {
      onEvent: event => events.push(event),
      approveToolCall: async () => { asked = true; return false },
    }, 'normal', { autoApprove: 'edits' })
    const result = await executor.dispatch({ id: 'c8', name: 'write_file', arguments: { path: 'src/new.ts' } }, signal())
    expect(result).toMatchObject({ success: true, content: 'written' })
    expect(asked).toBe(false)
    expect(events).toContainEqual({ type: 'progress', message: 'Auto-approved write_file (autoApprove: edits)' })
  })
})

describe('ToolExecutor workspace', () => {
  it('keeps the workspace root from deps', async () => {
    const root = mkdtempSync(join(tmpdir(), 'executor-'))
    try {
      const registry = new ToolRegistry()
      registry.register({ name: 'echo', description: 'echo', inputSchema: { type: 'object' }, effect: 'read', async execute() { return { ok: true, output: 'ok' } } })
      const policy = new PolicyEngine({ mode: 'normal', workspaceRoot: root })
      const executor = new ToolExecutor({ registry, getPolicy: () => policy, options: {}, sessionId: 's', getTurn: fakeTurn, tracker: () => new WorkspaceEvidenceTracker(root) })
      expect(await executor.dispatch({ id: 'c9', name: 'echo', arguments: {} }, signal())).toMatchObject({ success: true })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('ToolExecutor latest check', () => {
  const approve = { approveToolCall: async () => true }
  const outcome = { current: { ok: true } as { ok: boolean; code?: string } }
  const runCommand: ToolDefinition = {
    name: 'run_command', description: 'run', inputSchema: { type: 'object' }, effect: 'execute', mutation: 'workspace', mutationSource: 'shell',
    async execute(_input, context) {
      if (outcome.current.code !== 'spawn_failed' && outcome.current.code !== 'timeout') context.onExited?.()
      return outcome.current.ok ? { ok: true, output: 'passed' } : { ok: false, error: { code: outcome.current.code ?? 'execution_failed', message: 'failed' } }
    },
  }
  const call = (id: string, command: string, cwd?: string) => ({ id, name: 'run_command', arguments: cwd ? { command, cwd } : { command } })

  it('records a failed check without its filter', async () => {
    const turn = fakeTurn()
    const executor = setup([runCommand], approve, 'normal', undefined, turn)
    outcome.current = { ok: false }
    await executor.dispatch(call('k1', 'npm test 2>&1 | tail -3'), signal())
    expect(turn.lastCheck).toMatchObject({ command: 'npm test', passed: false })
  })

  it('lets the latest check win and records the revision after the call', async () => {
    const turn = fakeTurn()
    const executor = setup([runCommand], approve, 'normal', undefined, turn)
    outcome.current = { ok: false }
    await executor.dispatch(call('k1', 'npm test'), signal())
    outcome.current = { ok: true }
    await executor.dispatch(call('k2', 'npm test'), signal())
    expect(turn.lastCheck).toMatchObject({ command: 'npm test', passed: true, revision: turn.controller.getRevision() })
  })

  it('ignores checks that did not finish', async () => {
    const turn = fakeTurn()
    const executor = setup([runCommand], approve, 'normal', undefined, turn)
    outcome.current = { ok: false }
    await executor.dispatch(call('k1', 'npm test'), signal())
    const before = turn.lastCheck
    const denying = setup([runCommand], { approveToolCall: async () => false }, 'normal', undefined, turn)
    await denying.dispatch(call('k3', 'npm test'), signal())
    expect(turn.lastCheck).toBe(before)
    const controller = new AbortController()
    controller.abort()
    outcome.current = { ok: true }
    await executor.dispatch(call('k4', 'npm test'), controller.signal)
    expect(turn.lastCheck).toBe(before)
  })

  it('forgets the check when it times out, so a hanging check is not repeated', async () => {
    const turn = fakeTurn()
    const executor = setup([runCommand], approve, 'normal', undefined, turn)
    outcome.current = { ok: false }
    await executor.dispatch(call('k1', 'npm test'), signal())
    expect(turn.lastCheck).toBeDefined()
    outcome.current = { ok: false, code: 'timeout' }
    await executor.dispatch(call('k2', 'npm test'), signal())
    expect(turn.lastCheck).toBeUndefined()
  })

  it('tells the model a timed out recheck will not run again', async () => {
    const executor = setup([runCommand], approve, 'normal', undefined, fakeTurn())
    outcome.current = { ok: false, code: 'timeout' }
    const result = await executor.dispatch(call('recheck-1', 'npm test'), signal())
    expect(result.content).toContain('timed out')
    expect(result.content).toContain('will not run it again until you run it yourself')
  })

  it('ignores a repeat that was blocked or replayed', async () => {
    const turn = fakeTurn()
    const executor = setup([runCommand], approve, 'normal', undefined, turn)
    outcome.current = { ok: false }
    await executor.dispatch(call('k1', 'npm test'), signal())
    const before = turn.lastCheck
    turn.progress.reserveCheck = () => ({ kind: 'blocked', message: 'repeat' }) as never
    await executor.dispatch(call('k2', 'npm test'), signal())
    expect(turn.lastCheck).toBe(before)
    outcome.current = { ok: true }
    turn.progress.reserveCheck = () => ({ kind: 'replay', success: true, content: 'old', sourceToolCallId: 'k1' }) as never
    await executor.dispatch(call('k3', 'npm test'), signal())
    expect(turn.lastCheck).toBe(before)
  })

  it('ignores a check whose checkpoint failed before it ran', async () => {
    const turn = fakeTurn()
    const registry = new ToolRegistry()
    registry.register(runCommand)
    const policy = new PolicyEngine({ mode: 'normal', workspaceRoot: process.cwd() })
    const tracker = new WorkspaceEvidenceTracker(process.cwd())
    const executor = new ToolExecutor({ registry, getPolicy: () => policy, options: approve, sessionId: 's', getTurn: () => turn, checkpoint: async () => { throw new Error('disk full') }, tracker: () => tracker })
    outcome.current = { ok: true }
    const result = await executor.dispatch(call('k1', 'npm test'), signal())
    expect(result.success).toBe(false)
    expect(turn.lastCheck).toBeUndefined()
  })

  it('ignores a command that failed without reporting an exit', async () => {
    const turn = fakeTurn()
    const silent: ToolDefinition = { ...runCommand, async execute() { return { ok: false, error: { code: 'execution_failed', message: 'Failed to start' } } } }
    const silentExecutor = setup([silent], approve, 'normal', undefined, turn)
    await silentExecutor.dispatch(call('k1', 'npm test'), signal())
    expect(turn.lastCheck).toBeUndefined()
  })

  it('ignores checks in another directory', async () => {
    const turn = fakeTurn()
    const executor = setup([runCommand], approve, 'normal', undefined, turn)
    outcome.current = { ok: false }
    await executor.dispatch(call('k1', 'npm test', 'src'), signal())
    expect(turn.lastCheck).toBeUndefined()
  })

  it('limits and labels a recheck, and leaves other calls alone', async () => {
    const turn = fakeTurn()
    const executor = setup(shellTools, approve, 'normal', undefined, turn)
    const command = 'head -c 20000 /dev/zero | tr "\\0" a; echo LASTLINE'
    const recheck = await executor.dispatch(call('recheck-1', command), signal())
    expect(recheck.content.length).toBeLessThan(7 * 1024)
    expect(recheck.content.startsWith(`[Runtime re-ran \`${command}\` after your edit`)).toBe(true)
    expect(recheck.content).toContain('LASTLINE')
    expect(recheck.content).toContain('6144 bytes in all')
    const normal = await executor.dispatch(call('c1', command), signal())
    expect(normal.content.startsWith('[Runtime re-ran')).toBe(false)
    expect(normal.content.length).toBeGreaterThan(7 * 1024)
  })
})

describe('ToolExecutor recheck output and side effects', () => {
  const approve = { approveToolCall: async () => true }
  const call = (id: string, command: string) => ({ id, name: 'run_command', arguments: { command } })
  function counting(truncated: boolean, hook?: () => void) {
    const runs = { count: 0 }
    const tool: ToolDefinition = {
      name: 'run_command', description: 'run', inputSchema: { type: 'object' }, effect: 'execute', mutation: 'workspace', mutationSource: 'shell',
      async execute(_input, context) { runs.count++; hook?.(); context.onExited?.({ truncated }); return { ok: false, error: { code: 'execution_failed', message: 'failed' } } },
    }
    return { runs, tool }
  }
  const realTurn = () => ({ ...fakeTurn(), progress: new TurnProgress() }) as ExecutorTurn

  it.each(['npm test', 'npm test 2>&1 | tail -3'])('runs the model\'s own %s after a cut recheck', async command => {
    const { runs, tool } = counting(true)
    const executor = setup([tool], approve, 'normal', undefined, realTurn())
    const recheck = await executor.dispatch(call('recheck-1', 'npm test'), signal())
    expect(recheck.content).toContain('output was shortened')
    expect(recheck.content).not.toContain('do not run it again')
    await executor.dispatch(call('k1', command), signal())
    expect(runs.count).toBe(2)
  })

  it('still replays an uncut recheck for the same unfiltered check', async () => {
    const { runs, tool } = counting(false)
    const executor = setup([tool], approve, 'normal', undefined, realTurn())
    const recheck = await executor.dispatch(call('recheck-1', 'npm test'), signal())
    expect(recheck.content).toContain('do not run it again')
    const again = await executor.dispatch(call('k1', 'npm test'), signal())
    expect(runs.count).toBe(1)
    expect(again.content).toContain('Replayed historical result')
  })

  it('does not record a check that changed the workspace itself', async () => {
    const root = mkdtempSync(join(tmpdir(), 'executor-fix-'))
    try {
      const { tool } = counting(false, () => writeFileSync(join(root, 'tracked.txt'), String(Math.random())))
      const registry = new ToolRegistry()
      registry.register(tool)
      const policy = new PolicyEngine({ mode: 'normal', workspaceRoot: root })
      const turn = fakeTurn()
      const executor = new ToolExecutor({ registry, getPolicy: () => policy, options: approve, sessionId: 's', getTurn: () => turn, checkpoint: async () => {}, tracker: () => new WorkspaceEvidenceTracker(root) })
      await executor.dispatch(call('k1', 'npm test'), signal())
      expect(turn.lastCheck).toBeUndefined()
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})
