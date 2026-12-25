import { afterEach, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { settings } from '../config/settings.js'
import { Session } from '../session/session.js'
import { JsonlSessionStore } from '../sessions/store.js'
import type { ModelRequest, ProviderAdapter } from '../contracts/model.js'
import { lifecycleControlEvents } from '../test-utils/lifecycle.test-support.js'
import { fixture, signal } from './fixtures/client.test-support.js'
import { LanguageServicePool } from './pool.js'
import { createLspTools } from '../tools/lsp-tools.js'
import { SubagentSupervisor } from '../subagents/supervisor.js'
import { WorktreeManager, type WriterLease } from '../subagents/worktrees.js'
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup() })
function setup(approve = true, edit = false, mode = 'pull') {
  const f = fixture(mode)
  writeFileSync(join(f.root, 'a.ts'), 'const value = 1\nvalue')
  writeFileSync(join(f.root, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }))
  const previous = settings.lsp
  settings.lsp = { enabled: true, servers: [f.config] }
  const requests: ModelRequest[] = []
  const provider: ProviderAdapter = { async *stream(request) {
    const control = lifecycleControlEvents(request); if (control) { yield* control; return }
    requests.push(structuredClone(request))
    if (!request.messages.some(m => m.role === 'tool' && m.toolName === 'go_to_definition')) {
      yield { type: 'tool-call-delta', id: 'definition', name: 'go_to_definition', argumentsDelta: JSON.stringify({ path: 'a.ts', line: 2, character: 0 }) }
    } else if (edit && !request.messages.some(m => m.role === 'tool' && m.toolName === 'write_file')) {
      yield { type: 'tool-call-delta', id: 'edit', name: 'write_file', argumentsDelta: JSON.stringify({ path: 'a.ts', expected_sha256: createHash('sha256').update('const value = 1\nvalue').digest('hex'), content: 'const value = 2 // ERROR\nvalue' }) }
    } else if (edit && !request.messages.some(m => m.role === 'tool' && m.toolName === 'run_command')) {
      yield { type: 'tool-call-delta', id: 'test', name: 'run_command', argumentsDelta: JSON.stringify({ command: 'npm test' }) }
    } else yield { type: 'text-delta', text: 'Inspected the definition using the available evidence.' }
    yield { type: 'end' }
  } }
  const approvals: Array<{ toolName: string; summary: string }> = []
  const store = new JsonlSessionStore(join(f.root, 'sessions'))
  const session = new Session({ workspaceRoot: f.root, provider, subagents: false, model: 'fixture', onEvent: () => {}, store })
  session.approvals.onChange(request => { if (request) { approvals.push(request); session.approvals.answer(approve) } })
  cleanups.push(async () => { await session.close(); settings.lsp = previous; f.cleanup() })
  return { f, session, approvals, requests, store }
}
it('registers usable tools and authorizes the exact server executable before startup', async () => {
  const { f, session, approvals, requests } = setup()
  await session.chat('Inspect the definition of value', signal())
  expect(requests[0].tools?.map(t => t.name)).toEqual(expect.arrayContaining(['go_to_definition', 'find_references', 'hover_type', 'get_diagnostics']))
  expect(approvals).toEqual([expect.objectContaining({ toolName: 'lsp_start', summary: expect.stringContaining(f.config.command) })])
  const result = requests.flatMap(r => r.messages).find(m => m.role === 'tool' && m.toolName === 'go_to_definition')
  expect(result?.content).toContain('"path":"a.ts"')
  await session.close()
  for (const e of f.events().filter(e => e.event === 'start')) expect(() => process.kill(e.pid, 0)).toThrow()
})
it('does not spawn a configured server when host approval is denied', async () => {
  const { f, session, approvals, requests } = setup(false)
  await session.chat('Inspect the definition of value', signal())
  expect(approvals).toHaveLength(1)
  expect(f.events()).toEqual([])
  const result = requests.flatMap(r => r.messages).find(m => m.role === 'tool' && m.toolName === 'go_to_definition')
  expect(result?.content).toMatch(/unavailable|denied/i)
})
it('keeps registered LSP tools usable after session reset', async () => {
  const { f, session, approvals, requests } = setup()
  await session.chat('Inspect the definition of value', signal())
  await session.reset()
  requests.length = 0
  await session.chat('Inspect the definition again', signal())
  expect(f.events().filter(e => e.event === 'start')).toHaveLength(2)
  expect(approvals).toHaveLength(2)
  const result = requests.flatMap(r => r.messages).find(m => m.role === 'tool' && m.toolName === 'go_to_definition')
  expect(result?.content).toContain('"path":"a.ts"')
})
it('drains LSP when closing a session with a cancelled query', async () => {
  const { f, session } = setup(true, false, 'cancel-definition')
  const controller = new AbortController()
  const turn = session.chat('Inspect the definition', controller.signal)
  await vi.waitFor(() => expect(f.events().some(e => e.method === 'textDocument/definition')).toBe(true))
  const closing = session.close()
  controller.abort()
  await turn.catch(() => {})
  await closing
  expect(f.events().some(e => e.method === '$/cancelRequest')).toBe(true)
  for (const e of f.events().filter(e => e.event === 'start')) expect(() => process.kill(e.pid, 0)).toThrow()
})
it('adds bounded diagnostics after an edit only to the next request projection', async () => {
  const { session, requests, store } = setup(true, true)
  await session.chat('Inspect and update value, then verify it', signal())
  const afterEdit = requests.find(request => request.messages.some(m => m.role === 'tool' && m.toolName === 'write_file'))!
  const hint = afterEdit.messages.find(m => m.content.includes('[LSP diagnostics'))
  expect(hint?.content).toContain('fixture type error')
  expect(hint?.content.slice(hint.content.indexOf('[LSP diagnostics')).length).toBeLessThanOrEqual(2000)
  expect((await store.load(session.id)).messages.some(m => m.content.includes('[LSP diagnostics'))).toBe(false)
})
it('binds child RPC to its worktree and drains its LSP before workspace cleanup', async () => {
  const f = fixture()
  const childRoot = join(f.root, 'child-worktree'); mkdirSync(childRoot)
  writeFileSync(join(childRoot, 'a.ts'), 'const child = 1')
  const pool = new LanguageServicePool()
  const main = await pool.query(f.root, f.config, 'fixture/echo', {}, signal())
  let cleaned = false
  class ChildWorktrees extends WorktreeManager {
    override async acquireWriter(id: string): Promise<WriterLease> { return { id, workspaceRoot: childRoot, parentRoot: f.root, isolated: true, release: async () => {} } }
    override async collect(lease: WriterLease) { return { lease, patch: '', changedFiles: [] } }
    override async cleanup(_lease: WriterLease) {
      const starts = f.events().filter(e => e.event === 'start')
      expect(starts).toHaveLength(2)
      expect(() => process.kill(starts[1].pid, 0)).toThrow()
      cleaned = true
      return { removed: true as const }
    }
  }
  const provider: ProviderAdapter = { async *stream(request) {
    const control = lifecycleControlEvents(request); if (control) { yield* control; return }
    if (!request.messages.some(m => m.role === 'tool')) yield { type: 'tool-call-delta', id: 'child-def', name: 'go_to_definition', argumentsDelta: JSON.stringify({ path: 'a.ts', line: 1, character: 6 }) }
    else yield { type: 'text-delta', text: 'Inspected child definition.' }
    yield { type: 'end' }
  } }
  const supervisor = new SubagentSupervisor({ workspaceRoot: f.root, provider, parentTools: createLspTools(pool, { servers: [f.config] }), worktreeManager: new ChildWorktrees(f.root), releaseContext: root => pool.release(root) })
  try {
    const child = supervisor.spawn('implementer', 'Inspect the definition in the child worktree')
    await child.done
    expect(child.status).toBe('completed')
    expect(cleaned).toBe(true)
    expect(f.events().filter(e => e.method === 'initialize').map(e => e.params.rootUri)).toEqual([pathToFileURL(f.root).href, pathToFileURL(childRoot).href])
    expect(await pool.query(f.root, f.config, 'fixture/echo', {}, signal())).toEqual(main)
  } finally { await supervisor.shutdown(); await pool.close(); f.cleanup() }
})
