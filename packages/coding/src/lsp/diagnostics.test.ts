import { expect, it } from 'vitest'
import { DocumentSync } from './documents.js'
import { DiagnosticCollector } from './diagnostics.js'
const error = { path: 'a.ts', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, severity: 1, message: 'bad type' }
it('does not increment a document version for unchanged content', () => {
  const docs = new DocumentSync()
  const before = docs.open('a.ts', 'a😀\r\n')
  expect(docs.change('a.ts', 'a😀\r\n')).toEqual(before)
})
it('never reuses a closed document version on subsequent changes', () => {
  const docs = new DocumentSync()
  docs.open('a.ts', 'a'); docs.change('a.ts', 'b'); docs.close('a.ts')
  expect(docs.change('a.ts', 'c').version).toBeGreaterThan(2)
})
it('rejects old-version diagnostics even when the push contains a hash', () => {
  const docs = new DocumentSync()
  const old = docs.open('a.ts', 'old')
  docs.change('a.ts', 'new')
  const collector = new DiagnosticCollector(docs)
  collector.recordPush('a.ts', [], old.version, old.hash)
  expect(collector.snapshot('a.ts').freshness).toBe('stale')
})
it('keeps a correlated newer diagnostic when an older empty push arrives', () => {
  const docs = new DocumentSync()
  const old = docs.open('a.ts', 'old')
  const current = docs.change('a.ts', 'new')
  const collector = new DiagnosticCollector(docs)
  collector.recordPush('a.ts', [error], current.version, current.hash)
  collector.recordPush('a.ts', [], old.version, old.hash)
  expect(collector.snapshot('a.ts')).toMatchObject({ freshness: 'fresh', version: 2, items: [error] })
})
it('does not inherit provenance from a previous versioned push', () => {
  const docs = new DocumentSync(); const current = docs.open('a.ts', 'a')
  const collector = new DiagnosticCollector(docs)
  collector.recordPush('a.ts', [error], current.version, current.hash)
  collector.recordPush('a.ts', [])
  expect(collector.snapshot('a.ts')).toMatchObject({ freshness: 'observed', items: [] })
  expect(collector.snapshot('a.ts').version).toBeUndefined()
  expect(collector.snapshot('a.ts').sourceHash).toBeUndefined()
})
it('does not label an uncorrelated pull fresh and preserves unavailable in aggregates', () => {
  const docs = new DocumentSync(); docs.open('a.ts', 'a')
  const collector = new DiagnosticCollector(docs)
  collector.recordPull('a.ts', [])
  expect(collector.snapshot('a.ts').freshness).not.toBe('fresh')
  collector.markUnavailable('a.ts')
  expect(collector.snapshot().freshness).toBe('unavailable')
})
