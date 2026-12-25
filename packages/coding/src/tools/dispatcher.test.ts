import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync, symlinkSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { dispatchTool as dispatchUnreservedTool } from './dispatcher.js'
import { dispatchWithPermit as dispatchTool } from '../test-utils/tools.test-support.js'
import { issueExecutePermit } from './execute-permit.js'
import { ToolRegistry, type ToolContext, type ToolDefinition, type ToolExecution } from './registry.js'
import { PolicyEngine, type PolicyMode, type ToolEffect } from '../policy/engine.js'
import type { ToolCall } from '../contracts/model.js'

interface PathArgs {
  path: string
}

const pathSchema = {
  type: 'object',
  properties: { path: { type: 'string' } },
  required: ['path'],
  additionalProperties: false,
}

let workspaceRoot: string
let outsideRoot: string

beforeEach(() => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'dispatch-ws-'))
  outsideRoot = mkdtempSync(join(tmpdir(), 'dispatch-out-'))
})

afterEach(() => {
  rmSync(workspaceRoot, { recursive: true, force: true })
  rmSync(outsideRoot, { recursive: true, force: true })
})

function makeTool(
  name: string,
  effect: ToolEffect,
  execute: (input: unknown) => Promise<ToolExecution> = async () => ({ ok: true, output: 'done' }),
): ToolDefinition & { execute: ReturnType<typeof vi.fn> } {
  return {
    name,
    description: `${name} test tool`,
    inputSchema: pathSchema,
    effect,
    paths: input => [(input as PathArgs).path],
    execute: vi.fn(async (input: unknown) => execute(input)),
  } as ToolDefinition & { execute: ReturnType<typeof vi.fn> }
}

function setup(options: {
  mode?: PolicyMode
  tools?: ToolDefinition[]
  approve?: ToolContext['approve']
} = {}) {
  const registry = new ToolRegistry()
  for (const tool of options.tools ?? [makeTool('read_file', 'read'), makeTool('write_file', 'write')]) {
    registry.register(tool)
  }
  const context: ToolContext = {
    sessionId: 'session-1',
    agentId: 'main',
    policy: new PolicyEngine({ mode: options.mode ?? 'normal', workspaceRoot }),
    approve: options.approve,
    signal: new AbortController().signal,
  }
  const call = (name: string, args: Record<string, unknown>): ToolCall => ({
    id: `call-${name}-${Math.random().toString(36).slice(2)}`,
    name,
    arguments: args,
  })
  return { registry, context, call }
}

describe('ToolRegistry', () => {
  it('rejects duplicate tool names', () => {
    const registry = new ToolRegistry()
    registry.register(makeTool('read_file', 'read'))

    expect(() => registry.register(makeTool('read_file', 'read'))).toThrow(/read_file/)
  })

  it('rejects schemas that use keywords the validator does not support', () => {
    const registry = new ToolRegistry()
    const tool = makeTool('odd', 'read')
    tool.inputSchema = { type: 'object', properties: {}, patternProperties: {} }

    expect(() => registry.register(tool)).toThrow(/patternProperties/)
  })
})

describe('dispatchTool', () => {
  it('emits scoped notices for successful file edits and uncertain shell failures', async () => {
    const notices: unknown[] = []
    const file = { ...makeTool('edit_fixture', 'write'), mutation: 'paths' as const }
    const shell = { ...makeTool('shell_fixture', 'execute', async () => ({ ok: false as const, error: { code: 'execution_failed' as const, message: 'wrote then failed' } })), mutation: 'workspace' as const, mutationSource: 'shell' as const }
    const { registry, context, call } = setup({ tools: [file, shell], approve: async () => true })
    context.onMutation = notice => notices.push(notice)
    await dispatchTool(registry, call('edit_fixture', { path: 'a.ts' }), context)
    await dispatchTool(registry, call('shell_fixture', { path: 'a.ts' }), context)
    expect(notices).toEqual([
      { workspaceRoot, paths: ['a.ts'], source: 'file' },
      { workspaceRoot, paths: undefined, source: 'shell' },
    ])
  })
  it('invalidates uncertain external mutations that throw but not failed file edits', async () => {
    const notices: unknown[] = []
    const execute = async () => { throw new Error('connection lost after write') }
    const file = { ...makeTool('edit_fixture', 'write', execute), mutation: 'paths' as const }
    const mcp = { ...makeTool('mcp_fixture', 'external', execute), mutation: 'workspace' as const, mutationSource: 'mcp' as const }
    const { registry, context, call } = setup({ tools: [file, mcp], approve: async () => true })
    context.onMutation = notice => notices.push(notice)
    await dispatchTool(registry, call('edit_fixture', { path: 'a.ts' }), context)
    await dispatchTool(registry, call('mcp_fixture', { path: 'a.ts' }), context)
    expect(notices).toEqual([{ workspaceRoot, paths: undefined, source: 'mcp' }])
  })
  it('returns an authorized replay without executing the tool or notifying mutation', async () => {
    const notices: unknown[] = []
    const tool = { ...makeTool('check_fixture', 'execute'), mutation: 'workspace' as const, mutationSource: 'shell' as const }
    const { registry, context, call } = setup({ tools: [tool], approve: async () => true })
    const pending = call('check_fixture', { path: 'a.ts' })
    context.onMutation = notice => notices.push(notice)
    context.onDispatch = () => ({ type: 'replay', success: false, content: 'historical failure' })

    const result = await dispatchTool(registry, pending, context)

    expect(tool.execute).not.toHaveBeenCalled()
    expect(notices).toEqual([])
    expect(result).toEqual({
      ok: false, error: { code: 'execution_failed', message: 'historical failure' },
      toolCallId: pending.id, toolName: pending.name, replayed: true,
    })
  })

  it('does not replay when approval is denied', async () => {
    const tool = makeTool('check_fixture', 'write')
    const { registry, context, call } = setup({ tools: [tool], approve: async () => false })
    const onDispatch = vi.fn(() => ({ type: 'replay' as const, success: true, content: 'cached' }))
    context.onDispatch = onDispatch

    const result = await dispatchTool(registry, call('check_fixture', { path: 'a.ts' }), context)

    expect(result).toMatchObject({ ok: false, error: { code: 'approval_denied' } })
    expect(onDispatch).not.toHaveBeenCalled()
    expect(tool.execute).not.toHaveBeenCalled()
  })

  it('rejects a forged permit and consumes a genuine permit only once', async () => {
    const tool = makeTool('read_file', 'read')
    const { registry, context, call } = setup({ tools: [tool] })
    const action = call('read_file', { path: 'a.ts' })
    const executeContext = { taskId: 'task', requestId: 'request', phase: 'executing' }
    const executePermit = issueExecutePermit(executeContext, action.id)
    expect(await dispatchUnreservedTool(registry, action, { ...context, executeContext, executePermit: { ...executePermit } })).toMatchObject({ ok: false })
    expect(await dispatchUnreservedTool(registry, action, { ...context, executeContext, executePermit })).toMatchObject({ ok: true })
    expect(await dispatchUnreservedTool(registry, action, { ...context, executeContext, executePermit })).toMatchObject({ ok: false })
    expect(tool.execute).toHaveBeenCalledTimes(1)
  })

  it('rechecks the live phase after approval before executing', async () => {
    const tool = makeTool('write_file', 'write')
    const executeContext = { taskId: 'task', requestId: 'request', phase: 'executing' }
    const { registry, context, call } = setup({ tools: [tool], approve: async () => { executeContext.phase = 'reviewing'; return true } })
    const action = call('write_file', { path: 'a.ts' })
    const executePermit = issueExecutePermit(executeContext, action.id)
    expect(await dispatchUnreservedTool(registry, action, { ...context, executeContext, executePermit })).toMatchObject({ ok: false, error: { code: 'denied' } })
    expect(tool.execute).not.toHaveBeenCalled()
  })
  it('does not expire a permit while the user is deciding on approval', async () => {
    const tool = makeTool('write_file', 'write')
    const executeContext = { taskId: 'task', requestId: 'request', phase: 'executing' }
    const { registry, context, call } = setup({ tools: [tool], approve: async () => { vi.setSystemTime(Date.now() + 120_000); return true } })
    const action = call('write_file', { path: 'a.ts' })
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const executePermit = issueExecutePermit(executeContext, action.id)
      expect(await dispatchUnreservedTool(registry, action, { ...context, executeContext, executePermit })).toMatchObject({ ok: true })
      expect(tool.execute).toHaveBeenCalledTimes(1)
    } finally { vi.useRealTimers() }
  })

  it('still rejects a permit that expired before dispatch began', async () => {
    const tool = makeTool('read_file', 'read')
    const executeContext = { taskId: 'task', requestId: 'request', phase: 'executing' }
    const { registry, context, call } = setup({ tools: [tool] })
    const action = call('read_file', { path: 'a.ts' })
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const executePermit = issueExecutePermit(executeContext, action.id)
      vi.setSystemTime(Date.now() + 120_000)
      expect(await dispatchUnreservedTool(registry, action, { ...context, executeContext, executePermit })).toMatchObject({ ok: false, error: { message: 'Execute permit invalid: expired_permit' } })
      expect(tool.execute).not.toHaveBeenCalled()
    } finally { vi.useRealTimers() }
  })

  it('rejects a call without lifecycle authorization before approval', async () => {
    const tool = makeTool('write_file', 'write')
    const approve = vi.fn(async () => true)
    const { registry, context, call } = setup({ tools: [tool], approve })
    expect(await dispatchUnreservedTool(registry, call('write_file', { path: 'a.ts' }), context)).toMatchObject({ ok: false, error: { code: 'denied' } })
    expect(approve).not.toHaveBeenCalled()
    expect(tool.execute).not.toHaveBeenCalled()
  })

  it('does not request approval for an already cancelled write', async () => {
    const approve = vi.fn(async () => true)
    const { registry, context, call } = setup({ approve })
    const signal = AbortSignal.abort()
    expect(await dispatchTool(registry, call('write_file', { path: 'a.ts' }), { ...context, signal })).toMatchObject({ ok: false, error: { code: 'cancelled' } })
    expect(approve).not.toHaveBeenCalled()
  })
  it('does not call the handler when input violates the schema', async () => {
    const tool = makeTool('read_file', 'read')
    const { registry, context, call } = setup({ tools: [tool] })

    const wrongType = await dispatchTool(registry, call('read_file', { path: 42 }), context)
    const missing = await dispatchTool(registry, call('read_file', {}), context)
    const extra = await dispatchTool(registry, call('read_file', { path: 'a.ts', extra: true }), context)

    for (const result of [wrongType, missing, extra]) {
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.error.code).toBe('invalid_input')
    }
    expect(tool.execute).not.toHaveBeenCalled()
  })

  it('returns a structured error for an unregistered tool', async () => {
    const { registry, context, call } = setup()
    const toolCall = call('delete_everything', {})

    const result = await dispatchTool(registry, toolCall, context)

    expect(result).toMatchObject({
      toolCallId: toolCall.id,
      toolName: 'delete_everything',
      ok: false,
      error: { code: 'unknown_tool' },
    })
  })

  it('denies write tools in plan mode without calling the handler', async () => {
    const tool = makeTool('write_file', 'write')
    const approve = vi.fn(async () => true)
    const { registry, context, call } = setup({ mode: 'plan', tools: [tool], approve })

    const result = await dispatchTool(registry, call('write_file', { path: 'a.ts' }), context)

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('denied')
    expect(tool.execute).not.toHaveBeenCalled()
    expect(approve).not.toHaveBeenCalled()
  })

  it('denies tools with an undeclared effect', async () => {
    const tool = makeTool('mystery', 'unknown' as ToolEffect)
    const { registry, context, call } = setup({ tools: [tool] })

    const result = await dispatchTool(registry, call('mystery', { path: 'a.ts' }), context)

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('denied')
    expect(tool.execute).not.toHaveBeenCalled()
  })

  it('runs read tools in plan mode and keeps the tool call id', async () => {
    const tool = makeTool('read_file', 'read', async () => ({ ok: true, output: 'content' }))
    const { registry, context, call } = setup({ mode: 'plan', tools: [tool] })
    const toolCall = call('read_file', { path: 'src/index.ts' })

    const result = await dispatchTool(registry, toolCall, context)

    expect(result).toMatchObject({ toolCallId: toolCall.id, ok: true, output: 'content' })
    expect(tool.execute).toHaveBeenCalledWith({ path: 'src/index.ts' }, expect.objectContaining({ ...context, toolCallId: toolCall.id }))
  })

  it('denies paths outside the workspace before the handler runs', async () => {
    const tool = makeTool('read_file', 'read')
    const { registry, context, call } = setup({ tools: [tool] })

    const relative = await dispatchTool(registry, call('read_file', { path: '../../etc/passwd' }), context)
    const absolute = await dispatchTool(registry, call('read_file', { path: join(outsideRoot, 'x.txt') }), context)

    for (const result of [relative, absolute]) {
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.error.code).toBe('denied')
    }
    expect(tool.execute).not.toHaveBeenCalled()
  })

  it('denies a symlink that escapes the workspace', async () => {
    symlinkSync(outsideRoot, join(workspaceRoot, 'escape'))
    const tool = makeTool('read_file', 'read')
    const { registry, context, call } = setup({ tools: [tool] })

    const result = await dispatchTool(registry, call('read_file', { path: 'escape/secret.txt' }), context)

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('denied')
    expect(tool.execute).not.toHaveBeenCalled()
  })

  it('blocks ask-decisions when no approval handler is available', async () => {
    const tool = makeTool('write_file', 'write')
    const { registry, context, call } = setup({ tools: [tool] })

    const result = await dispatchTool(registry, call('write_file', { path: 'a.ts' }), context)

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('approval_required')
    expect(tool.execute).not.toHaveBeenCalled()
  })

  it('does not run a write when the user refuses', async () => {
    const tool = makeTool('write_file', 'write')
    const approve = vi.fn(async () => false)
    const { registry, context, call } = setup({ tools: [tool], approve })

    const result = await dispatchTool(registry, call('write_file', { path: 'a.ts' }), context)

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('approval_denied')
    expect(tool.execute).not.toHaveBeenCalled()
  })

  it('treats a one-time approval as valid for that call only', async () => {
    const tool = makeTool('write_file', 'write')
    const approve = vi.fn(async () => true)
    const { registry, context, call } = setup({ tools: [tool], approve })

    const first = await dispatchTool(registry, call('write_file', { path: 'a.ts' }), context)
    const second = await dispatchTool(registry, call('write_file', { path: 'a.ts' }), context)

    expect(first.ok).toBe(true)
    expect(second.ok).toBe(true)
    expect(approve).toHaveBeenCalledTimes(2)
    expect(tool.execute).toHaveBeenCalledTimes(2)
  })

  it('returns a structured error when the handler throws', async () => {
    const tool = makeTool('read_file', 'read', async () => {
      throw new Error('disk gone')
    })
    const { registry, context, call } = setup({ tools: [tool] })

    const result = await dispatchTool(registry, call('read_file', { path: 'a.ts' }), context)

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.code).toBe('execution_failed')
      expect(result.error.message).toContain('disk gone')
    }
  })

  it('does not run a tool when the signal is already aborted', async () => {
    const tool = makeTool('read_file', 'read')
    const { registry, context, call } = setup({ tools: [tool] })
    const controller = new AbortController()
    controller.abort()

    const result = await dispatchTool(registry, call('read_file', { path: 'a.ts' }), { ...context, signal: controller.signal })

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('cancelled')
    expect(tool.execute).not.toHaveBeenCalled()
  })
})
