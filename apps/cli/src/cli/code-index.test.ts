import { describe, expect, it } from 'vitest'
import { EXIT_CANCELLED, parseSearchLimit, runCodeIndex } from './code-index.js'
import type { runSearchWorker } from '@turnweave/coding/code-search/client.js'

function capture() {
  const out: string[] = [], err: string[] = []
  return { out, err, output: { write: (text: string) => { out.push(text) }, writeError: (text: string) => { err.push(text) } } }
}

describe('parseSearchLimit', () => {
  it.each([['5', 5], ['1', 1], ['20', 20], [' 7 ', 7]])('accepts %s', (value, expected) => expect(parseSearchLimit(value)).toBe(expected))
  it.each(['abc', '0', '21', '1.5', '', '-1', '1e1', 'NaN'])('rejects %s', value => expect(parseSearchLimit(value)).toBeUndefined())
  it('rejects NaN numbers', () => expect(parseSearchLimit(NaN)).toBeUndefined())
})

describe('runCodeIndex', () => {
  it('rejects an invalid limit before contacting the worker', async () => {
    const { err, out, output } = capture()
    let called = false
    const worker = (async () => { called = true }) as unknown as typeof runSearchWorker
    expect(await runCodeIndex('search', { search: { query: 'x', limit: NaN } }, output, worker)).toBe(1)
    expect(called).toBe(false)
    expect(out).toEqual([])
    expect(err[0]).toContain('limit must be an integer from 1 to 20')
  })

  it('reports errors on stderr, as JSON when requested', async () => {
    const { err, out, output } = capture()
    const worker = (async () => { throw new Error('boom') }) as unknown as typeof runSearchWorker
    expect(await runCodeIndex('status', { json: true }, output, worker)).toBe(1)
    expect(out).toEqual([])
    expect(JSON.parse(err[0])).toEqual({ error: 'boom' })
  })

  it('exits with the SIGINT status when cancelled', async () => {
    const { err, output } = capture()
    const worker = ((_request: unknown, signal: AbortSignal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('Code search cancelled')))
      setImmediate(() => process.emit('SIGINT'))
    })) as unknown as typeof runSearchWorker
    expect(await runCodeIndex('build', {}, output, worker)).toBe(EXIT_CANCELLED)
    expect(err[0]).toContain('cancelled')
  })

  it('passes --force through to the build request', async () => {
    const { output } = capture()
    const requests: unknown[] = []
    const worker = (async (request: unknown) => { requests.push(request); return { indexed: false, workspaceRoot: '/w', files: 0, symbols: 0, skipped: 0, warnings: [] } }) as unknown as typeof runSearchWorker
    expect(await runCodeIndex('build', { force: true }, output, worker)).toBe(0)
    expect(requests[0]).toMatchObject({ operation: 'build', force: true })
  })
})
