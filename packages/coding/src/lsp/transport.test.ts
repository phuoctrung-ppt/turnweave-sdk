import { afterEach, expect, it, vi } from 'vitest'
import { pathToFileURL } from 'node:url'
import { readFileSync } from 'node:fs'
import { startTransport, type LspTransport } from './transport.js'
import { fixture, signal } from './fixtures/client.test-support.js'

const fixtures: ReturnType<typeof fixture>[] = []
const transports: LspTransport[] = []
afterEach(async () => { await Promise.all(transports.splice(0).map(t => t.close())); fixtures.splice(0).forEach(f => f.cleanup()) })
async function start(mode = 'pull', abort = signal()) {
  const f = fixture(mode); fixtures.push(f)
  const t = await startTransport({ config: f.config, root: f.root }, abort)
  transports.push(t)
  return { f, t }
}
it('handles partial frames and multiple frames with encoded workspace URI', async () => {
  const { f, t } = await start()
  const extras: unknown[] = []
  t.connection.onNotification('fixture/extra', value => extras.push(value.values))
  expect(await t.request('fixture/fragments', {}, signal())).toBe('a😀b')
  await vi.waitFor(() => expect(extras).toEqual([[1, 2]]))
  expect(f.events().find(e => e.method === 'initialize').params.rootUri).toBe(pathToFileURL(f.root).href)
})
it('rejects a server negotiating unsupported position encoding', async () => {
  await expect(start('utf8')).rejects.toThrow(/encoding/i)
})
it('rejects oversized frames before accepting the body', async () => {
  const { t } = await start()
  await expect(t.request('fixture/oversize', {}, signal())).rejects.toThrow(/size|large|limit/i)
})
it('sends protocol cancellation and releases a pending request', async () => {
  const { f, t } = await start()
  const controller = new AbortController()
  const pending = t.request('fixture/wait', {}, controller.signal)
  const rejected = expect(pending).rejects.toThrow(/cancel/i)
  await vi.waitFor(() => expect(f.events().some(e => e.method === 'fixture/wait')).toBe(true))
  controller.abort()
  await rejected
  await vi.waitFor(() => expect(f.events().some(e => e.method === '$/cancelRequest')).toBe(true))
})
it('aborts initialization and closes the process promptly', async () => {
  const f = fixture('hung'); fixtures.push(f)
  const controller = new AbortController()
  const pending = startTransport({ config: f.config, root: f.root }, controller.signal)
  const rejected = expect(pending).rejects.toThrow(/cancel/i)
  await vi.waitFor(() => expect(f.events().some(e => e.method === 'initialize')).toBe(true))
  controller.abort()
  await rejected
  for (const e of f.events().filter(e => e.event === 'start')) expect(() => process.kill(e.pid, 0)).toThrow()
}, 10000)
it('bounds hung startup and awaits shutdown before exit', async () => {
  await expect(start('hung')).rejects.toThrow(/timeout/i)
}, 10000)
it.each(['shutdown', 'crash'])('kills remaining server descendants after leader %s', async reason => {
  const { f, t } = await start('grandchild')
  const descendant = f.events().find(e => e.event === 'grandchild').pid
  if (reason === 'crash') await expect(t.request('fixture/crash', {}, signal())).rejects.toThrow(/closed/)
  await t.close()
  await vi.waitFor(() => {
    let running = false
    try { running = !/State:\s+Z/.test(readFileSync('/proc/' + descendant + '/status', 'utf8')) } catch { /* gone */ }
    expect(running).toBe(false)
  }, { timeout: 1000 })
})
it('rejects requests on a broken stdin pipe without an unhandled rejection', async () => {
  const { t } = await start()
  const unhandled: unknown[] = []
  const record = (reason: unknown) => { unhandled.push(reason) }
  process.on('unhandledRejection', record)
  try {
    // The server is still running, but its stdin is gone (e.g. EPIPE before the exit event).
    t.child.stdin!.destroy()
    await expect(t.request('textDocument/hover', {}, signal())).rejects.toThrow(/LSP/)
    expect(t.isAlive()).toBe(false)
    await t.close()
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(unhandled).toEqual([])
  } finally { process.off('unhandledRejection', record) }
})
