import { workspaceCheck } from '../test-utils/workspace-check.test-support.js'
import { lifecycleControlEvents } from '../test-utils/lifecycle.test-support.js'
import { describe, it, expect } from 'vitest'
import { Agent } from './core.js'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { CodeSearchIndex } from '../code-search/engine.js'
import { createSemanticSearchTool } from '../tools/semantic-search.js'
import { fileTools } from '../tools/file-tools.js'
import { shellTools } from '../tools/shell.js'
import type { ModelEvent, ModelRequest, ProviderAdapter, ProviderState } from '../contracts/model.js'

class FakeProvider implements ProviderAdapter {
  readonly requests: ModelRequest[] = []
  constructor(private readonly turn: (index: number, request: ModelRequest) => ModelEvent[], private readonly validate?: ReturnType<typeof workspaceCheck>) {}
  async *stream(request: ModelRequest): AsyncIterable<ModelEvent> {
    const control = lifecycleControlEvents(request); if (control) { yield* control; return }

    this.requests.push(request)
    const events = this.turn(this.requests.length - 1, request)
    yield* this.validate ? this.validate(request, events) : events
  }
}

function text(content: string): ModelEvent[] {
  return [{ type: 'text-delta', text: content }, { type: 'end' }]
}

function toolCall(id: string, name: string, args: Record<string, unknown>): ModelEvent[] {
  return [{ type: 'tool-call-delta', id, name, argumentsDelta: JSON.stringify(args) }, { type: 'end' }]
}

describe('Repeated tool call guard', () => {
  it('stops a provider that keeps changing output filters after the check allowance is exhausted', async () => {
    const root = mkdtempSync(join(tmpdir(), 'loop-check-refusal-'))
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { typecheck: 'node check.cjs' } }))
    writeFileSync(join(root, 'check.cjs'), "require('node:fs').appendFileSync('attempts.log', 'x'); console.error('failure ' + Date.now()); process.exit(1)")
    try {
      const provider = new FakeProvider(index => toolCall(`check${index}`, 'run_command', { command: `npm run typecheck 2>&1 | tail -${index + 1}` }))
      const agent = new Agent(provider, { model: 'fake', workspaceRoot: root, limits: { maxConsecutiveErrors: 5, maxRepeatedToolSignature: 10 }, approveToolCall: async () => true })
      expect(await agent.chat('Implement the next task')).toMatchObject({ stopReason: 'max_consecutive_errors', toolCallCount: 5 })
      expect(readFileSync(join(root, 'attempts.log'), 'utf8')).toBe('xx')
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it.each([false, true])('bounds verification reruns across output filters and permits checks after an edit (fallback=%s)', async fallback => {
    const root = mkdtempSync(join(tmpdir(), 'loop-checks-'))
    writeFileSync(join(root, 'target.ts'), 'before\n')
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node check.cjs' } }))
    writeFileSync(join(root, 'check.cjs'), "const fs = require('node:fs'); fs.appendFileSync('attempts.log', 'x'); console.log('FAIL ' + Date.now()); process.exit(fs.readFileSync('target.ts', 'utf8').includes('after') ? 0 : 1)")
    try {
      const provider = new FakeProvider(index => {
        if (index === 0) return toolCall('first', 'run_command', { command: 'npm test 2>&1 | tail -25' })
        if (index === 1) return toolCall('second', 'run_command', { command: 'npm run test 2>&1 | grep -E "FAIL|failed" | head -40' })
        if (index === 2 || index === 4) {
          const args = { command: index === 2 ? 'npm test | tail -15' : 'npm run test | head -10' }
          return fallback ? text(JSON.stringify({ name: 'run_command', arguments: args })) : toolCall(`blocked${index}`, 'run_command', args)
        }
        if (index === 3) return toolCall('inspect', 'read_file', { path: 'target.ts' })
        if (index === 5) return toolCall('edit', 'str_replace', { path: 'target.ts', old_str: 'before', new_str: 'after' })
        if (index === 6) return toolCall('fresh-check', 'run_command', { command: 'npm test' })
        return text('implemented and verified')
      })
      const agent = new Agent(provider, { model: 'fake', workspaceRoot: root, approveToolCall: async () => true })
      expect(await agent.chat('Implement after in target.ts')).toMatchObject({ stopReason: 'completed' })
      expect(readFileSync(join(root, 'attempts.log'), 'utf8')).toBe('xxx')
      const results = agent.getHistory().filter(message => message.role === 'tool')
      expect(results[2]).toMatchObject({ toolSuccess: false, content: expect.stringContaining('not executed') })
      expect(results[4]).toMatchObject({ toolSuccess: false, content: expect.stringContaining('not executed') })
      expect(results[6]).toMatchObject({ toolCallId: 'fresh-check', toolSuccess: true })
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('can obtain completion evidence after two filtered checks without making another edit', async () => {
    const root = mkdtempSync(join(tmpdir(), 'loop-check-evidence-'))
    writeFileSync(join(root, 'target.ts'), 'before\n')
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node check.cjs' } }))
    writeFileSync(join(root, 'check.cjs'), "const fs = require('node:fs'); fs.appendFileSync('attempts.log', 'x'); console.log('checked ' + Date.now()); process.exit(fs.readFileSync('target.ts', 'utf8').includes('after') ? 0 : 1)")
    try {
      const provider = new FakeProvider(index => index === 0
        ? toolCall('edit', 'str_replace', { path: 'target.ts', old_str: 'before', new_str: 'after' })
        : index < 3 ? toolCall(`filtered${index}`, 'run_command', { command: `npm test | tail -${index}` })
        : index === 3 ? toolCall('evidence', 'run_command', { command: 'npm test' }) : text('implemented'))
      const agent = new Agent(provider, { model: 'fake', workspaceRoot: root, approveToolCall: async () => true })
      expect(await agent.chat('Implement after')).toMatchObject({ stopReason: 'completed', toolCallCount: 4 })
      expect(readFileSync(join(root, 'attempts.log'), 'utf8')).toBe('xxx')
      expect(agent.getLoopSnapshot()?.controller.checks).toEqual(expect.arrayContaining([
        expect.objectContaining({ toolCallId: 'evidence', success: true }),
      ]))
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('rejects a stalled shell call without replay and leaves alternative commands under approval', async () => {
    const root = mkdtempSync(join(tmpdir(), 'loop-shell-'))
    let approvals = 0
    const command = 'printf x >> attempts; printf stable'
    try {
      const provider = new FakeProvider(index => index < 4
        ? toolCall(`shell${index}`, 'run_command', { command })
        : index === 4 ? toolCall('alternative', 'run_command', { command: 'printf forbidden > alternative' })
        : text('review complete'), workspaceCheck(root, {"attempts": "xxx"}))
      const agent = new Agent(provider, { model: 'fake', workspaceRoot: root,
        approveToolCall: async call => call.arguments.command === 'node --test validate.test.cjs' || ++approvals <= 3 })
      expect(await agent.chat('Review the evidence')).toMatchObject({ content: 'review complete', stopReason: 'completed' })
      expect(readFileSync(join(root, 'attempts'), 'utf8')).toBe('xxx')
      expect(approvals).toBe(4)
      expect(provider.requests[3].tools.some(tool => tool.name === 'run_command')).toBe(true)
      expect(provider.requests[3].messages.at(-1)?.content).toContain('[Loop recovery]')
      expect(agent.getHistory().find(message => message.role === 'tool' && message.toolCallId === 'shell3'))
        .toMatchObject({ toolSuccess: false, content: expect.stringContaining('not executed') })
      expect(agent.getHistory().find(message => message.role === 'tool' && message.toolCallId === 'alternative'))
        .toMatchObject({ toolSuccess: false })
      expect(() => readFileSync(join(root, 'alternative'))).toThrow()
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it.each([false, true])('bounds identical empty searches even with interleaved successful shell calls (mixed=%s)', async mixed => {
    const root = mkdtempSync(join(tmpdir(), 'loop-empty-search-'))
    writeFileSync(join(root, 'target.ts'), 'export const value = 1\n')
    const searchTurns = mixed ? [0, 2, 4, 5] : [0, 1, 2, 3]
    try {
      const provider = new FakeProvider(index => index <= searchTurns[3]
        ? searchTurns.includes(index) ? toolCall(`search${index}`, 'search_code', { query: 'missing_symbol', path: '.' })
          : toolCall(`shell${index}`, 'run_command', { command: 'printf unchanged' })
        : index === searchTurns[3] + 1 ? toolCall('alternative', 'search_code', { query: 'value', path: '.' })
        : text('found relevant symbol'))
      const agent = new Agent(provider, { model: 'fake', workspaceRoot: root, approveToolCall: async () => true })
      expect(await agent.chat('Locate the symbol')).toMatchObject({ stopReason: 'completed' })
      expect(agent.getHistory().find(message => message.role === 'tool' && message.toolCallId === `search${searchTurns[3]}`))
        .toMatchObject({ toolSuccess: false, content: expect.stringContaining('not executed') })
      expect(agent.getHistory().find(message => message.role === 'tool' && message.toolCallId === 'alternative'))
        .toMatchObject({ toolSuccess: true, content: expect.stringContaining('target.ts:1:') })
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('freezes exact-call restrictions across a write in the same native batch', async () => {
    const root = mkdtempSync(join(tmpdir(), 'loop-shell-write-'))
    writeFileSync(join(root, 'target.ts'), 'before\n')
    const command = 'cat target.ts'
    try {
      const provider = new FakeProvider(index => index < 3
        ? toolCall(`shell${index}`, 'run_command', { command })
        : index === 3 ? [
          ...toolCall('edit', 'str_replace', { path: 'target.ts', old_str: 'before', new_str: 'after' }).slice(0, -1),
          ...toolCall('blocked', 'run_command', { command }),
        ] : index === 4 ? toolCall('alternative', 'run_command', { command: 'printf another-step' })
        : index === 5 ? toolCall('fresh', 'run_command', { command }) : text('verified'), workspaceCheck(root, {"target.ts": "after"}))
      const agent = new Agent(provider, { model: 'fake', workspaceRoot: root, approveToolCall: async () => true })
      expect(await agent.chat('Update and verify')).toMatchObject({ stopReason: 'completed' })
      expect(agent.getHistory().find(message => message.role === 'tool' && message.toolCallId === 'blocked'))
        .toMatchObject({ toolSuccess: false, content: expect.stringContaining('not executed') })
      expect(agent.getHistory().find(message => message.role === 'tool' && message.toolCallId === 'fresh'))
        .toMatchObject({ toolSuccess: true, content: expect.stringContaining('after') })
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it.each(['run_command', 'search_code'])('enforces exact %s restrictions on text fallback and re-arms only when ignored', async name => {
    const root = mkdtempSync(join(tmpdir(), 'loop-exact-fallback-'))
    writeFileSync(join(root, 'target.ts'), 'stable\n')
    const args = name === 'run_command' ? { command: 'cat target.ts' } : { query: 'stable', path: '.' }
    try {
      const provider = new FakeProvider(index => index < 3
        ? toolCall(`initial${index}`, name, args)
        : index < 5 ? text(JSON.stringify({ name, arguments: args }))
        : index === 5 ? toolCall('other-step', 'list_dir', { path: '.' })
        : index === 6 ? toolCall('fresh', name, args) : text('analysis complete'))
      const agent = new Agent(provider, { model: 'fake', workspaceRoot: root, approveToolCall: async () => true })
      expect(await agent.chat('Review the evidence')).toMatchObject({ content: 'analysis complete', stopReason: 'completed', toolCallCount: 7 })
      const results = agent.getHistory().filter(message => message.role === 'tool')
      expect(results.slice(3, 5)).toEqual([
        expect.objectContaining({ toolSuccess: false, content: expect.stringContaining('not executed') }),
        expect.objectContaining({ toolSuccess: false, content: expect.stringContaining('not executed') }),
      ])
      expect(results.at(-1)).toMatchObject({ toolCallId: 'fresh', toolSuccess: true, content: expect.stringContaining('stable') })
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('permits shell verification again after an explicit edit or changing output', async () => {
    const root = mkdtempSync(join(tmpdir(), 'loop-shell-fresh-'))
    writeFileSync(join(root, 'target.ts'), 'before\n')
    try {
      const provider = new FakeProvider(index => {
        if (index < 3) return toolCall(`shell${index}`, 'run_command', { command: 'cat target.ts' })
        if (index === 3) return toolCall('edit', 'str_replace', { path: 'target.ts', old_str: 'before', new_str: 'after' })
        if (index < 7) {
          if (index > 4) writeFileSync(join(root, 'target.ts'), `external ${index}\n`)
          return toolCall(`fresh${index}`, 'run_command', { command: 'cat target.ts' })
        }
        return text('verified')
      }, workspaceCheck(root, {"target.ts": "external 6"}))
      const agent = new Agent(provider, { model: 'fake', workspaceRoot: root, approveToolCall: async () => true })
      expect(await agent.chat('Update and verify')).toMatchObject({ stopReason: 'completed' })
      expect(agent.getHistory().find(message => message.role === 'tool' && message.toolCallId === 'fresh4'))
        .toMatchObject({ toolSuccess: true, content: expect.stringContaining('after') })
      expect(agent.getHistory().find(message => message.role === 'tool' && message.toolCallId === 'fresh6'))
        .toMatchObject({ toolSuccess: true, content: expect.stringContaining('external 6') })
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('changes the available actions when a reader ignores prose recovery hints', async () => {
    const root = mkdtempSync(join(tmpdir(), 'loop-enforced-'))
    writeFileSync(join(root, 'target.ts'), 'export const value = 1\n')
    try {
      const provider = new FakeProvider((index, request) => {
        if (readFileSync(join(root, 'target.ts'), 'utf8').includes('value = 2')) return text('implemented')
        // Reproduces a model ignoring every advisory hint. It changes course only
        // when the runtime actually removes the stalled action from the tools.
        return request.tools.some(tool => tool.name === 'read_file')
          ? toolCall(`r${index}`, 'read_file', { path: 'target.ts' })
          : toolCall('edit', 'str_replace', { path: 'target.ts', old_str: 'value = 1', new_str: 'value = 2' })
      }, workspaceCheck(root, {"target.ts": "value = 2"}))
      const agent = new Agent(provider, { model: 'fake', workspaceRoot: root, approveToolCall: async () => true })
      expect(await agent.chat('Implement value = 2')).toMatchObject({ stopReason: 'completed', toolCallCount: 5 })
      expect(readFileSync(join(root, 'target.ts'), 'utf8')).toContain('value = 2')
      expect(provider.requests[3].tools.some(tool => tool.name === 'read_file')).toBe(false)
      expect(provider.requests[3].tools.some(tool => tool.name === 'str_replace')).toBe(true)
      expect(provider.requests[3].messages.at(-1)?.content).toContain('temporarily unavailable')
      expect(provider.requests[4].tools.some(tool => tool.name === 'read_file')).toBe(true)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('rejects native calls to a withdrawn reader, pairs the batch, then permits fresh reads after editing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'loop-withdrawn-'))
    writeFileSync(join(root, 'target.ts'), 'export const value = 1\n')
    try {
      const provider = new FakeProvider(index => index < 3
        ? toolCall(`r${index}`, 'read_file', { path: 'target.ts' })
        : index === 3 ? [
          ...toolCall('blocked1', 'read_file', { path: 'target.ts' }).slice(0, -1),
          ...toolCall('blocked2', 'read_file', { path: 'target.ts' }).slice(0, -1),
          ...toolCall('edit', 'str_replace', { path: 'target.ts', old_str: 'value = 1', new_str: 'value = 2' }),
        ] : index === 4 ? toolCall('fresh', 'read_file', { path: 'target.ts' }) : text('done'), workspaceCheck(root, {"target.ts": "value = 2"}))
      const agent = new Agent(provider, { model: 'fake', workspaceRoot: root, approveToolCall: async () => true })
      expect(await agent.chat('Implement value = 2')).toMatchObject({ stopReason: 'completed', toolCallCount: 8 })
      const history = agent.getHistory()
      for (const id of ['blocked1', 'blocked2']) {
        expect(history.find(message => message.role === 'tool' && message.toolCallId === id))
          .toMatchObject({ toolSuccess: false, content: expect.stringContaining('temporarily unavailable') })
      }
      expect(history.find(message => message.role === 'tool' && message.toolCallId === 'fresh'))
        .toMatchObject({ toolSuccess: true, content: expect.stringContaining('value = 2') })
      expect(history.filter(message => message.role === 'tool')).toHaveLength(8)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('finishes an already advertised read batch before withdrawing the reader on the next request', async () => {
    const root = mkdtempSync(join(tmpdir(), 'loop-batch-threshold-'))
    writeFileSync(join(root, 'target.ts'), 'unchanged\n')
    try {
      const provider = new FakeProvider(index => index === 0 ? [
        ...[0, 1, 2].flatMap(i => toolCall(`r${i}`, 'read_file', { path: 'target.ts' }).slice(0, -1)),
        { type: 'end' },
      ] : text('analysis'))
      const agent = new Agent(provider, { model: 'fake', workspaceRoot: root })
      expect(await agent.chat('Analyze this file')).toMatchObject({ stopReason: 'completed', toolCallCount: 3 })
      expect(agent.getHistory().filter(message => message.role === 'tool' && message.toolSuccess)).toHaveLength(3)
      expect(provider.requests[1].tools.some(tool => tool.name === 'read_file')).toBe(false)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('keeps hard quotas when a provider refuses to leave the withdrawn read tool', async () => {
    const root = mkdtempSync(join(tmpdir(), 'loop-refusal-'))
    writeFileSync(join(root, 'target.ts'), 'unchanged\n')
    try {
      const provider = new FakeProvider(index => toolCall(`r${index}`, 'read_file', { path: 'target.ts' }))
      const agent = new Agent(provider, { model: 'fake', workspaceRoot: root, limits: { maxRepeatedToolSignature: 6 } })
      expect(await agent.chat('Analyze this file')).toMatchObject({ stopReason: 'repeated_tool_call', toolCallCount: 6 })
      const results = agent.getHistory().filter(message => message.role === 'tool')
      expect(results.filter(message => message.toolSuccess)).toHaveLength(3)
      expect(results.filter(message => !message.toolSuccess)).toHaveLength(3)
      expect(provider.requests.slice(3).every(request => !request.tools.some(tool => tool.name === 'read_file'))).toBe(true)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('keeps the request restriction after a preceding edit without rewriting opaque provider history', async () => {
    const root = mkdtempSync(join(tmpdir(), 'loop-signed-'))
    writeFileSync(join(root, 'target.ts'), 'export const value = 1\n')
    const calls = [
      { id: 'edit', name: 'str_replace', arguments: { path: 'target.ts', old_str: 'value = 1', new_str: 'value = 2' } },
      { id: 'blocked', name: 'read_file', arguments: { path: 'target.ts' } },
    ]
    const opaque: ProviderState = { version: 1, provider: 'fake', endpoint: 'test', model: 'fake',
      data: { signature: 'opaque-bytes', blocks: calls }, text: '', toolCalls: calls }
    try {
      const provider = new FakeProvider(index => index < 3
        ? toolCall(`r${index}`, 'read_file', { path: 'target.ts' })
        : index === 3 ? [
          ...calls.flatMap(call => toolCall(call.id, call.name, call.arguments).slice(0, -1)),
          { type: 'end', providerState: opaque },
        ] : text('done'), workspaceCheck(root, {"target.ts": "value = 2"}))
      const agent = new Agent(provider, { model: 'fake', workspaceRoot: root, approveToolCall: async () => true })
      expect(await agent.chat('Implement value = 2')).toMatchObject({ stopReason: 'completed' })
      expect(readFileSync(join(root, 'target.ts'), 'utf8')).toContain('value = 2')
      expect(agent.getHistory().find(message => message.role === 'assistant' && message.providerState))
        .toMatchObject({ toolCalls: calls, providerState: opaque })
      expect(agent.getHistory().find(message => message.role === 'tool' && message.toolCallId === 'blocked'))
        .toMatchObject({ toolSuccess: false, content: expect.stringContaining('not executed') })
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('rejects text-fallback calls to the withdrawn reader instead of completing the turn with JSON', async () => {
    const root = mkdtempSync(join(tmpdir(), 'loop-text-fallback-'))
    writeFileSync(join(root, 'target.ts'), 'unchanged\n')
    try {
      const provider = new FakeProvider(index => index < 3
        ? toolCall(`r${index}`, 'read_file', { path: 'target.ts' })
        : index === 3 ? text(JSON.stringify({ name: 'read_file', arguments: { path: 'target.ts' } })) : text('analysis'))
      const agent = new Agent(provider, { model: 'fake', workspaceRoot: root })
      expect(await agent.chat('Analyze this file')).toMatchObject({ stopReason: 'completed', content: 'analysis', toolCallCount: 4 })
      expect(agent.getHistory().filter(message => message.role === 'tool').at(-1))
        .toMatchObject({ toolSuccess: false, content: expect.stringContaining('temporarily unavailable') })
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('recognizes the same read with implicit and explicit default ranges', async () => {
    const root = mkdtempSync(join(tmpdir(), 'loop-default-range-'))
    writeFileSync(join(root, 'target.ts'), 'unchanged\n')
    try {
      const provider = new FakeProvider(index => index < 3
        ? toolCall(`r${index}`, 'read_file', { path: 'target.ts', ...(index === 1 ? { offset: 1 } : index === 2 ? { offset: 1, limit: 200 } : {}) })
        : text('analysis'))
      const agent = new Agent(provider, { model: 'fake', workspaceRoot: root })
      await agent.chat('Analyze this file')
      expect(provider.requests[3].tools.some(tool => tool.name === 'read_file')).toBe(false)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('restores the reader after another step in plan mode and observes external changes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'loop-readonly-'))
    writeFileSync(join(root, 'target.ts'), 'original\n')
    try {
      const provider = new FakeProvider(index => {
        if (index < 3) return toolCall(`r${index}`, 'read_file', { path: 'target.ts' })
        if (index === 3) return toolCall('list', 'list_dir', { path: '.' })
        if (index === 4) {
          // Another process/editor changes the file; no successful agent write
          // is required before the next read can observe the new content.
          writeFileSync(join(root, 'target.ts'), 'external change\n')
          return toolCall('fresh', 'read_file', { path: 'target.ts' })
        }
        return text('analysis')
      })
      const agent = new Agent(provider, { model: 'fake', workspaceRoot: root, mode: 'plan' })
      expect(await agent.chat('Analyze this file')).toMatchObject({ stopReason: 'completed' })
      expect(provider.requests[3].tools.some(tool => tool.name === 'read_file')).toBe(false)
      expect(provider.requests[3].messages.at(-1)?.content).toContain('Remain read-only')
      expect(provider.requests[4].tools.some(tool => tool.name === 'read_file')).toBe(true)
      expect(agent.getHistory().find(message => message.role === 'tool' && message.toolCallId === 'fresh'))
        .toMatchObject({ toolSuccess: true, content: expect.stringContaining('external change') })
      expect(agent.getHistory().flatMap(message => message.role === 'assistant' ? message.toolCalls ?? [] : [])
        .every(call => ['read_file', 'list_dir'].includes(call.name))).toBe(true)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('does not withdraw the reader for new ranges or changing file content', async () => {
    const root = mkdtempSync(join(tmpdir(), 'loop-ranges-'))
    const lines = Array.from({ length: 450 }, (_, i) => `line ${i + 1}`).join('\n')
    writeFileSync(join(root, 'target.ts'), lines)
    try {
      const provider = new FakeProvider(index => {
        if (index < 3) return toolCall(`range${index}`, 'read_file', { path: 'target.ts', offset: index * 200 + 1 })
        if (index < 6) {
          writeFileSync(join(root, 'target.ts'), `revision ${index}\n`)
          return toolCall(`changed${index}`, 'read_file', { path: 'target.ts' })
        }
        return text('analysis')
      })
      const agent = new Agent(provider, { model: 'fake', workspaceRoot: root })
      expect(await agent.chat('Read relevant ranges')).toMatchObject({ stopReason: 'completed' })
      expect(provider.requests.every(request => request.tools.some(tool => tool.name === 'read_file'))).toBe(true)
      expect(agent.getHistory().filter(message => message.role === 'tool' && message.toolSuccess)).toHaveLength(6)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('can recover via real AST retrieval, edit the discovered file and verify it with a command', async () => {
    const root = mkdtempSync(join(tmpdir(), 'loop-search-'))
    writeFileSync(join(root, 'notes.txt'), 'Find the implementation in this repo.')
    writeFileSync(join(root, 'answer.mjs'), 'export function answer() { return 1 }\n')
    writeFileSync(join(root, 'answer.test.mjs'), "import { test } from 'node:test'; import assert from 'node:assert/strict'; import { answer } from './answer.mjs'; test('answer', () => assert.equal(answer(), 2));\n")
    try {
      const index = new CodeSearchIndex({ workspaceRoot: root, cacheRoot: join(root, '.cache'), ignore: [] })
      const search = createSemanticSearchTool((_root, query, signal) => index.search(query, signal))
      const provider = new FakeProvider((turn, request) => {
        if (turn < 3) return toolCall(`r${turn}`, 'read_file', { path: 'notes.txt' })
        if (turn === 3 && request.messages.at(-1)?.content.includes('semantic_search')) return toolCall('s', 'semantic_search', { query: 'answer' })
        if (turn === 4 && request.messages.at(-1)?.content.includes('answer.mjs:1')) return toolCall('edit', 'str_replace', { path: 'answer.mjs', old_str: 'return 1', new_str: 'return 2' })
        if (turn === 5) return toolCall('test', 'run_command', { command: 'node --test answer.test.mjs' })
        return text('reviewed')
      })
      const agent = new Agent(provider, { model: 'fake', workspaceRoot: root, approveToolCall: async () => true,
        initialTools: [...fileTools.filter(tool => tool.name !== 'semantic_search'), search, ...shellTools] })
      expect(await agent.chat('Make answer return 2 and verify it')).toMatchObject({ stopReason: 'completed' })
      expect(readFileSync(join(root, 'answer.mjs'), 'utf8')).toContain('return 2')
      expect(agent.getHistory().filter(message => message.role === 'tool' && ['s', 'edit', 'test'].includes(message.toolCallId)))
        .toEqual(expect.arrayContaining([
          expect.objectContaining({ toolCallId: 's', toolSuccess: true, content: expect.stringContaining('answer.mjs:1') }),
          expect.objectContaining({ toolCallId: 'edit', toolSuccess: true }),
          expect.objectContaining({ toolCallId: 'test', toolSuccess: true }),
        ]))
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('gives a stalled reader a recovery request before the hard stop so it can implement', async () => {
    const root = mkdtempSync(join(tmpdir(), 'loop-recovery-'))
    writeFileSync(join(root, 'target.ts'), 'export const value = 1\n')
    try {
      const provider = new FakeProvider((index, request) => index < 3 || index === 3 && !request.messages.at(-1)?.content.includes('[Loop recovery]')
        ? toolCall(`r${index}`, 'read_file', { path: 'target.ts' })
        : index === 3 ? toolCall('w', 'str_replace', { path: 'target.ts', old_str: 'value = 1', new_str: 'value = 2' }) : text('implemented'), workspaceCheck(root, {"target.ts": "value = 2"}))
      const agent = new Agent(provider, { model: 'fake', workspaceRoot: root, approveToolCall: async () => true })
      expect(await agent.chat('Implement value = 2')).toMatchObject({ stopReason: 'completed' })
      expect(readFileSync(join(root, 'target.ts'), 'utf8')).toContain('value = 2')
      const recovery = provider.requests[3].messages.at(-1)!.content
      expect(recovery).toContain('[Loop recovery]')
      expect(recovery).toContain('read_file')
      expect(recovery).toContain('semantic_search')
      expect(agent.getHistory().some(message => message.content.includes('[Loop recovery]'))).toBe(false)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('detects alternating repeated reads, but allows fresh content after an edit', async () => {
    const root = mkdtempSync(join(tmpdir(), 'loop-fresh-'))
    writeFileSync(join(root, 'a.ts'), 'a')
    writeFileSync(join(root, 'b.ts'), 'b')
    try {
      const provider = new FakeProvider(index => index < 6
        ? toolCall(`r${index}`, 'read_file', { path: index % 2 ? 'b.ts' : 'a.ts' })
        : index === 6 ? toolCall('w', 'str_replace', { path: 'a.ts', old_str: 'a', new_str: 'changed' })
        : index === 7 ? toolCall('fresh', 'read_file', { path: 'a.ts' }) : text('done'), workspaceCheck(root, {"a.ts": "changed"}))
      const agent = new Agent(provider, { model: 'fake', workspaceRoot: root, approveToolCall: async () => true })
      await agent.chat('fix a')
      expect(provider.requests[5].messages.at(-1)!.content).toContain('[Loop recovery]')
      // Rejections remain in tool history; transient runtime reminders reset.
      expect(provider.requests[8].messages.some(message => message.role === 'user' && message.content.includes('[Loop recovery]'))).toBe(false)
      expect(provider.requests[8].messages.at(-1)!.content).toContain('changed')
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('nudges prolonged exploration without forcing mutations in plan mode', async () => {
    const root = mkdtempSync(join(tmpdir(), 'loop-plan-'))
    try {
      for (let i = 0; i < 14; i++) writeFileSync(join(root, `${i}.ts`), `export const v${i} = ${i}`)
      const provider = new FakeProvider(index => index < 14 ? toolCall(`r${index}`, 'read_file', { path: `${index}.ts` }) : text('plan'))
      const agent = new Agent(provider, { model: 'fake', workspaceRoot: root, mode: 'plan' })
      expect(await agent.chat('Analyze architecture')).toMatchObject({ content: 'plan', stopReason: 'completed' })
      expect(provider.requests[12].messages.at(-1)!.content).toContain('[Progress check]')
      expect(provider.requests[12].messages.at(-1)!.content).toContain('read-only')
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('replays a stable verification result after authorization without executing the command twice', async () => {
    const root = mkdtempSync(join(tmpdir(), 'loop-check-replay-'))
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node check.cjs' } }))
    writeFileSync(join(root, 'check.cjs'), "console.log('historical PASS output')")
    let approvals = 0
    try {
      const provider = new FakeProvider(index => index === 0
        ? toolCall('source-check', 'run_command', { command: 'npm test' })
        : index === 1
          ? toolCall('replayed-check', 'run_command', { command: 'npm run test' })
          : text('verification considered'))
      const agent = new Agent(provider, {
        model: 'fake', workspaceRoot: root,
        approveToolCall: async () => { approvals++; return true },
      })

      expect(await agent.chat('Verify the implementation')).toMatchObject({ stopReason: 'completed' })
      const results = agent.getHistory().filter(message => message.role === 'tool')
      expect(results[0]).toMatchObject({ toolCallId: 'source-check', toolSuccess: true })
      expect(results[1]).toMatchObject({
        toolCallId: 'replayed-check', toolSuccess: true,
        content: expect.stringContaining('historical result; this call was not executed'),
      })
      expect(results[1]?.content).toContain('historical PASS output')
      expect(approvals).toBe(2)
      expect(provider.requests).toHaveLength(3)
      expect(agent.getLoopSnapshot()?.progress.observations).toHaveLength(1)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('replays a failed verification result, then permits a fresh check after repair', async () => {
    const root = mkdtempSync(join(tmpdir(), 'loop-failed-check-replay-'))
    writeFileSync(join(root, 'target.ts'), 'before\n')
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node check.cjs' } }))
    writeFileSync(join(root, 'check.cjs'), "const fs = require('node:fs'); fs.appendFileSync('attempts.log', 'x'); const passed = fs.readFileSync('target.ts', 'utf8').includes('after'); console.log(passed ? 'PASS' : 'FAIL: target not repaired'); process.exit(passed ? 0 : 1)")
    let checksAfterReplay: Array<{ toolCallId: string }> = []
    try {
      const provider = new FakeProvider(index => {
        if (index === 2) checksAfterReplay = agent.getLoopSnapshot()?.controller.checks ?? []
        return index === 0
          ? toolCall('source-failed-check', 'run_command', { command: 'npm test' })
          : index === 1 ? toolCall('replayed-failed-check', 'run_command', { command: 'npm run test' })
          : index === 2 ? toolCall('repair', 'str_replace', { path: 'target.ts', old_str: 'before', new_str: 'after' })
          : index === 3 ? toolCall('fresh-check', 'run_command', { command: 'npm test' })
          : text('repaired and verified')
      })
      const agent = new Agent(provider, { model: 'fake', workspaceRoot: root, approveToolCall: async () => true })

      expect(await agent.chat('Repair target.ts and verify it')).toMatchObject({ stopReason: 'completed' })
      const results = agent.getHistory().filter(message => message.role === 'tool')
      expect(results[0]).toMatchObject({ toolCallId: 'source-failed-check', toolSuccess: false })
      expect(results[1]).toMatchObject({
        toolCallId: 'replayed-failed-check', toolSuccess: false,
        content: expect.stringContaining('historical result; this call was not executed'),
      })
      expect(results[1]?.content).toContain('Source status: FAILED')
      expect(results[2]).toMatchObject({ toolCallId: 'repair', toolSuccess: true })
      expect(results[3]).toMatchObject({ toolCallId: 'fresh-check', toolSuccess: true, content: expect.stringContaining('PASS') })
      expect(readFileSync(join(root, 'attempts.log'), 'utf8')).toBe('xx')
      expect(checksAfterReplay.map(check => check.toolCallId)).toEqual(['source-failed-check'])
      // The repair invalidates the earlier check; replay adds no evidence of its own.
      expect(agent.getLoopSnapshot()?.controller.checks.map(check => check.toolCallId)).toEqual(['fresh-check'])
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('executes a fresh verification instead of replaying after a workspace edit', async () => {
    const root = mkdtempSync(join(tmpdir(), 'loop-stale-check-replay-'))
    writeFileSync(join(root, 'target.ts'), 'before\n')
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node check.cjs' } }))
    writeFileSync(join(root, 'check.cjs'), "const fs = require('node:fs'); fs.appendFileSync('attempts.log', 'x'); console.log('PASS ' + fs.readFileSync('target.ts', 'utf8').trim())")
    try {
      const provider = new FakeProvider(index => index === 0
        ? toolCall('source-check', 'run_command', { command: 'npm test' })
        : index === 1 ? toolCall('edit-workspace', 'str_replace', { path: 'target.ts', old_str: 'before', new_str: 'after' })
        : index === 2 ? toolCall('fresh-after-edit', 'run_command', { command: 'npm run test' })
        : text('fresh workspace verification complete'))
      const agent = new Agent(provider, { model: 'fake', workspaceRoot: root, approveToolCall: async () => true })

      expect(await agent.chat('Edit target.ts and verify')).toMatchObject({ stopReason: 'completed' })
      const results = agent.getHistory().filter(message => message.role === 'tool')
      expect(results[2]).toMatchObject({ toolCallId: 'fresh-after-edit', toolSuccess: true })
      expect(results[2]?.content).toContain('PASS after')
      expect(results[2]?.content).not.toContain('historical result')
      expect(readFileSync(join(root, 'attempts.log'), 'utf8')).toBe('xx')
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('stops when the same tool call repeats beyond the configured limit', async () => {
    const provider = new FakeProvider(index => index < 20 ? toolCall(`c${index}`, 'list_dir', { path: '.' }) : text('done'))
    const agent = new Agent(provider, { model: 'fake', limits: { maxRepeatedToolSignature: 3 }, approveToolCall: async () => true })
    const result = await agent.chat('loop')
    expect(result.stopReason).toBe('repeated_tool_call')
  })
})
