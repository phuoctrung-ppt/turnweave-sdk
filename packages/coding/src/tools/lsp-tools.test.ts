import { afterEach, expect, it } from 'vitest'
import { writeFileSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createLspTools } from './lsp-tools.js'
import { LanguageServicePool } from '../lsp/pool.js'
import { fixture, signal } from '../lsp/fixtures/client.test-support.js'
import { PolicyEngine } from '../policy/engine.js'
import type { ToolContext } from './registry.js'
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const close of cleanups.splice(0)) await close() })
function setup(mode = 'pull') {
  const f = fixture(mode)
  const pool = new LanguageServicePool()
  cleanups.push(async () => { await pool.close(); f.cleanup() })
  writeFileSync(join(f.root, 'a.ts'), 'const a = "😀"\r\na')
  const tools = createLspTools(pool, { servers: [f.config] })
  const context = (plan = false): ToolContext => ({ sessionId: 'fixture', agentId: 'main', policy: new PolicyEngine({ mode: plan ? 'plan' : 'normal', workspaceRoot: f.root }), signal: signal() })
  const run = async (name: string, args: unknown, plan = false) => tools.find(t => t.name === name)!.execute(args, context(plan))
  return { f, pool, run }
}
it('uses trusted factory config and converts tool coordinates to LSP coordinates', async () => {
  const { run } = setup()
  const result = await run('go_to_definition', { path: 'a.ts', line: 2, character: 0 })
  expect(result.ok).toBe(true)
  if (result.ok) expect(JSON.parse(result.output)).toMatchObject({ locations: [{ path: 'a.ts', range: { start: { line: 1, character: 0 } } }] })
})
it('caps references and hover with explicit truncation', async () => {
  const { run } = setup()
  const result = await run('find_references', { path: 'a.ts', line: 1, character: 6 })
  expect(result.ok).toBe(true)
  if (result.ok) { expect(JSON.parse(result.output).locations).toHaveLength(100); expect(JSON.parse(result.output).truncated).toBe(true) }
  const hover = await run('hover_type', { path: 'a.ts', line: 1, character: 6 })
  expect(hover.ok).toBe(true)
  if (hover.ok) { expect(hover.output.length).toBeLessThanOrEqual(4000); expect(hover.output).toContain('[truncated]') }
})
it.each([{ line: 0, character: 0 }, { line: 1, character: -1 }, { line: 3, character: 0 }, { line: 2, character: 9 }, { line: 1.5, character: 0 }])('rejects invalid source position %j without spawning', async position => {
  const { f, run } = setup()
  expect(await run('go_to_definition', { path: 'a.ts', ...position })).toMatchObject({ ok: false, error: { code: 'invalid_input' } })
  expect(f.events()).toEqual([])
})
it('uses only hash-valid snapshots for all four tools in plan mode', async () => {
  const { f, run } = setup()
  const args = { path: 'a.ts', line: 2, character: 0 }
  const missing = await run('go_to_definition', args, true)
  expect(missing.ok && missing.output).toContain('unavailable')
  expect(f.events()).toEqual([])
  const live = await run('go_to_definition', args)
  const diagnostics = await run('get_diagnostics', { path: 'a.ts' })
  expect(diagnostics.ok && JSON.parse(diagnostics.output).freshness).toBe('fresh')
  const before = f.events().length
  expect(await run('go_to_definition', args, true)).toEqual(live)
  writeFileSync(join(f.root, 'a.ts'), 'ERROR\na')
  const stale = await run('get_diagnostics', { path: 'a.ts' }, true)
  expect(stale.ok && JSON.parse(stale.output).freshness).toBe('stale')
  expect((await run('go_to_definition', args, true))).not.toEqual(live)
  expect(f.events()).toHaveLength(before)
})
it('denies symlink input escapes and outside-workspace definition output', async () => {
  const { f, run } = setup()
  symlinkSync('/etc', join(f.root, 'escape'))
  expect(await run('go_to_definition', { path: 'escape/passwd', line: 1, character: 0 })).toMatchObject({ ok: false, error: { code: 'denied' } })
  const outsidePool = { query: async () => [{ uri: pathToFileURL('/etc/passwd').href, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } }] }
  const tool = createLspTools(outsidePool as unknown as LanguageServicePool, { servers: [f.config] })[0]
  expect(await tool.execute({ path: 'a.ts', line: 1, character: 0 }, { sessionId: 's', agentId: 'main', policy: new PolicyEngine({ mode: 'normal', workspaceRoot: f.root }), signal: signal() })).toMatchObject({ ok: false, error: { code: 'denied' } })
})
it('returns actionable unavailable for a language without a configured server', async () => {
  const { f, run } = setup()
  writeFileSync(join(f.root, 'a.py'), 'print(1)')
  const result = await run('hover_type', { path: 'a.py', line: 1, character: 0 })
  expect(result.ok && result.output).toMatch(/unavailable.*server/i)
  expect(f.events()).toEqual([])
})
