import { afterEach, expect, it, vi } from 'vitest'
import { LanguageServicePool } from './pool.js'
import { fixture, signal } from './fixtures/client.test-support.js'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
const fixtures: ReturnType<typeof fixture>[] = []
const pools: LanguageServicePool[] = []
afterEach(async () => { await Promise.all(pools.splice(0).map(p => p.close())); fixtures.splice(0).forEach(f => f.cleanup()) })
const setup = (mode = 'pull', options = {}) => { const f = fixture(mode); fixtures.push(f); const p = new LanguageServicePool(options); pools.push(p); return { f, p } }
it('coalesces concurrent startup for the same workspace and config', async () => {
  const { f, p } = setup()
  const [a, b] = await Promise.all([p.query(f.root, f.config, 'fixture/echo', {}, signal()), p.query(f.root, f.config, 'fixture/echo', {}, signal())])
  expect(a).toEqual(b)
  expect(f.events().filter(e => e.event === 'start')).toHaveLength(1)
})
it('does not spawn when authorization denies startup', async () => {
  const { f, p } = setup('pull', { authorizeStart: async () => false })
  await expect(p.query(f.root, f.config, 'fixture/echo', {}, signal())).rejects.toThrow(/denied/i)
  expect(f.events()).toEqual([])
})
it('closes an initializing server and refuses queries after close', async () => {
  const { f, p } = setup('hung')
  const pending = p.query(f.root, f.config, 'fixture/echo', {}, signal())
  const rejected = expect(pending).rejects.toThrow(/closed|cancel/i)
  await vi.waitFor(() => expect(f.events().some(e => e.method === 'initialize')).toBe(true))
  await p.close()
  await rejected
  await expect(p.query(f.root, f.config, 'fixture/echo', {}, signal())).rejects.toThrow(/closed/i)
}, 10000)
it('reclaims idle servers and authorizes restart for the next query', async () => {
  const { f, p } = setup()
  const a = await p.query(f.root, f.config, 'fixture/echo', {}, signal())
  await p.closeIdle(Date.now() + 60_001)
  const b = await p.query(f.root, f.config, 'fixture/echo', {}, signal())
  expect(a).not.toEqual(b)
})
it('opens and changes source with monotonic versions before querying diagnostics', async () => {
  const { f, p } = setup()
  const path = join(f.root, 'a.ts'); writeFileSync(path, 'ERROR')
  const params = { textDocument: { uri: pathToFileURL(path).href } }
  expect(await p.query(f.root, f.config, 'textDocument/diagnostic', params, signal())).toMatchObject({ items: [{ message: 'fixture type error' }] })
  writeFileSync(path, 'fixed')
  p.notifyMutation({ workspaceRoot: f.root, source: 'shell' })
  expect(await p.query(f.root, f.config, 'textDocument/diagnostic', params, signal())).toMatchObject({ items: [] })
  const changes = f.events().filter(e => /didOpen|didChange/.test(e.method ?? ''))
  expect(changes.map(e => e.params.textDocument.version)).toEqual([1, 2])
})
it.each([['push', 'fresh'], ['versionless', 'observed']])('collects %s diagnostics without inventing provenance', async (mode, freshness) => {
  const { f, p } = setup(mode)
  writeFileSync(join(f.root, 'a.ts'), 'ERROR')
  const result = await p.getDiagnostics(f.root, f.config, 'a.ts', signal())
  expect(result).toMatchObject({ freshness, items: [{ message: 'fixture type error' }] })
  expect(f.events().some(e => e.method === 'textDocument/diagnostic')).toBe(false)
})
it('does not turn an unchanged pull without a cached full report into clean', async () => {
  const { f, p } = setup('unchanged')
  writeFileSync(join(f.root, 'a.ts'), 'ERROR')
  expect(await p.getDiagnostics(f.root, f.config, 'a.ts', signal())).toMatchObject({ freshness: 'unavailable', items: [] })
})
it('debounces file notices and syncs the latest content without another query', async () => {
  const { f, p } = setup('push')
  const path = join(f.root, 'a.ts'); writeFileSync(path, 'ok')
  await p.getDiagnostics(f.root, f.config, 'a.ts', signal())
  for (const text of ['change', 'ERROR']) {
    writeFileSync(path, text)
    p.notifyMutation({ workspaceRoot: f.root, paths: ['a.ts'], source: 'file' })
  }
  await vi.waitFor(() => {
    const changes = f.events().filter(e => e.method === 'textDocument/didChange')
    expect(changes).toHaveLength(1)
    expect(changes[0].params.contentChanges).toEqual([{ text: 'ERROR' }])
  })
})
it('keeps late old push results stale after a workspace mutation and resyncs a version barrier', async () => {
  const { f, p } = setup('push')
  const path = join(f.root, 'a.ts'); writeFileSync(path, 'ERROR')
  await p.getDiagnostics(f.root, f.config, 'a.ts', signal())
  p.notifyMutation({ workspaceRoot: f.root, source: 'shell' })
  await p.query(f.root, f.config, 'fixture/publish', { uri: pathToFileURL(path).href, version: 1, diagnostics: [] }, signal())
  expect(p.diagnosticSnapshot(f.root, f.config, 'a.ts').freshness).toBe('stale')
  expect(await p.getDiagnostics(f.root, f.config, 'a.ts', signal())).toMatchObject({ freshness: 'fresh', version: 2, items: [{ message: 'fixture type error' }] })
})
it('does not interpret malformed diagnostics as an empty clean report', async () => {
  const { f, p } = setup('malformed'); writeFileSync(join(f.root, 'a.ts'), 'ERROR')
  expect(await p.getDiagnostics(f.root, f.config, 'a.ts', signal())).toMatchObject({ freshness: 'unavailable' })
})
it('caps diagnostics at 200 and reports truncation', async () => {
  const { f, p } = setup('many'); writeFileSync(join(f.root, 'a.ts'), 'ERROR')
  const result = await p.getDiagnostics(f.root, f.config, 'a.ts', signal())
  expect(result.items).toHaveLength(200)
  expect(result).toMatchObject({ freshness: 'fresh', truncated: true })
})
it('returns unavailable after the diagnostic deadline rather than clean', async () => {
  const { f, p } = setup('silent'); writeFileSync(join(f.root, 'a.ts'), 'ERROR')
  expect(await p.getDiagnostics(f.root, f.config, 'a.ts', signal())).toMatchObject({ freshness: 'unavailable' })
}, 10000)
it('stops queued refreshes and disallows server requests after entering plan mode', async () => {
  const { f, p } = setup('push'); writeFileSync(join(f.root, 'a.ts'), 'ok')
  await p.getDiagnostics(f.root, f.config, 'a.ts', signal())
  p.notifyMutation({ workspaceRoot: f.root, paths: ['a.ts'], source: 'file' })
  p.setMode('plan')
  await expect(p.query(f.root, f.config, 'fixture/echo', {}, signal())).rejects.toThrow(/plan/i)
  expect(p.diagnosticSnapshot(f.root, f.config, 'a.ts').freshness).toBe('stale')
})
it('enforces the pool cap without evicting active requests and restarts a crashed server on the next query only', async () => {
  const { f, p } = setup('pull', { maxServers: 1 })
  const controller = new AbortController()
  const pending = p.query(f.root, f.config, 'fixture/wait', {}, controller.signal)
  const stopped = expect(pending).rejects.toThrow(/cancel/i)
  await vi.waitFor(() => expect(f.events().some(e => e.method === 'fixture/wait')).toBe(true))
  await expect(p.query(f.root, { ...f.config, id: 'other' }, 'fixture/echo', {}, signal())).rejects.toThrow(/limit/i)
  expect(f.events().filter(e => e.event === 'start')).toHaveLength(1)
  controller.abort(); await stopped
  await expect(p.query(f.root, f.config, 'fixture/crash', {}, signal())).rejects.toThrow(/closed/i)
  expect(f.events().filter(e => e.event === 'start')).toHaveLength(1)
  await p.query(f.root, f.config, 'fixture/echo', {}, signal())
  expect(f.events().filter(e => e.event === 'start')).toHaveLength(2)
})
it('does not deadlock background refresh when a server crashes before the debounce fires', async () => {
  const f = fixture('pull'); fixtures.push(f)
  const p = new LanguageServicePool()
  writeFileSync(join(f.root, 'a.ts'), 'ERROR')
  await p.getDiagnostics(f.root, f.config, 'a.ts', signal())
  await expect(p.query(f.root, f.config, 'fixture/crash', {}, signal())).rejects.toThrow(/closed/i)
  p.notifyMutation({ workspaceRoot: f.root, paths: ['a.ts'], source: 'file' })
  await new Promise(resolve => setTimeout(resolve, 300))
  const result = await Promise.race([p.query(f.root, f.config, 'fixture/echo', {}, AbortSignal.timeout(1000)).then(() => 'responded'), new Promise(resolve => setTimeout(() => resolve('deadlocked'), 1500))])
  // Avoid a hanging test cleanup while demonstrating the broken lifecycle.
  if (result === 'responded') await p.close()
  expect(result).toBe('responded')
})
it('invalidates plan navigation when an unopened definition target changes externally', async () => {
  const { f, p } = setup('cross-file')
  writeFileSync(join(f.root, 'a.ts'), 'value')
  writeFileSync(join(f.root, 'b.ts'), 'const value = 1')
  const params = { textDocument: { uri: pathToFileURL(join(f.root, 'a.ts')).href }, position: { line: 0, character: 0 } }
  const result = await p.query(f.root, f.config, 'textDocument/definition', params, signal())
  p.setMode('plan')
  expect(p.querySnapshot(f.root, f.config, 'textDocument/definition', params)).toEqual(result)
  writeFileSync(join(f.root, 'b.ts'), '\nconst value = 1')
  expect(p.querySnapshot(f.root, f.config, 'textDocument/definition', params)).toBeUndefined()
})
it('cancels a query waiting behind allocation cleanup', async () => {
  const { f, p } = setup('hung-shutdown', { maxServers: 1 })
  await p.query(f.root, f.config, 'fixture/echo', {}, signal())
  const eviction = p.query(f.root, { ...f.config, id: 'replacement' }, 'fixture/echo', {}, signal())
  const pending = p.query(f.root, f.config, 'fixture/echo', {}, AbortSignal.timeout(50))
  const result = await Promise.race([pending.catch(e => e.message), new Promise(resolve => setTimeout(() => resolve('still waiting'), 300))])
  await eviction
  expect(result).toMatch(/cancel/i)
})
