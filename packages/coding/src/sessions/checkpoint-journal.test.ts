import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, readFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { JsonlSessionStore } from './store.js'
import { CheckpointJournal } from './checkpoint-journal.js'
import type { ModelMessage } from '../contracts/model.js'

describe('CheckpointJournal', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ckpt-journal-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  it('writes only messages after the unchanged prefix and replays the full history', async () => {
    const store = new JsonlSessionStore(dir)
    const journal = new CheckpointJournal((id, event) => store.append(id, event))
    const a: ModelMessage = { role: 'user', content: 'a'.repeat(500) }
    const b: ModelMessage = { role: 'assistant', content: 'b' }
    const c: ModelMessage = { role: 'user', content: 'c' }
    await journal.write('s', undefined, [a])
    await journal.write('s', undefined, [a, b])
    await journal.write('s', undefined, [a, b, c])
    expect(readFileSync(join(dir, 's.jsonl'), 'utf8').split('a'.repeat(500)).length - 1).toBe(1)
    expect((await store.load('s')).messages).toEqual([a, b, c])
  })

  it('rewrites from the first replaced message when history is edited', async () => {
    const store = new JsonlSessionStore(dir)
    const journal = new CheckpointJournal((id, event) => store.append(id, event))
    const a: ModelMessage = { role: 'user', content: 'a' }
    const b: ModelMessage = { role: 'assistant', content: 'b', internal: true }
    await journal.write('s', undefined, [a, b, { role: 'user', content: 'dropped' }])
    const published: ModelMessage = { role: 'assistant', content: 'b' }
    await journal.write('s', undefined, [a, published])
    expect((await store.load('s')).messages).toEqual([a, published])
  })

  it('writes the full history when the session changes', async () => {
    const store = new JsonlSessionStore(dir)
    const journal = new CheckpointJournal((id, event) => store.append(id, event))
    const a: ModelMessage = { role: 'user', content: 'a' }
    const b: ModelMessage = { role: 'assistant', content: 'b' }
    await journal.write('first', undefined, [a])
    await journal.write('second', undefined, [a, b])
    expect((await store.load('second')).messages).toEqual([a, b])
  })

  it('stays consistent when checkpoints overlap', async () => {
    const store = new JsonlSessionStore(dir)
    const journal = new CheckpointJournal((id, event) => store.append(id, event))
    const a: ModelMessage = { role: 'user', content: 'a' }
    const b: ModelMessage = { role: 'assistant', content: 'b', internal: true }
    const published: ModelMessage = { role: 'assistant', content: 'b' }
    const c: ModelMessage = { role: 'user', content: 'c' }
    await journal.write('s', undefined, [a, b])
    await Promise.all([journal.write('s', undefined, [a, published]), journal.write('s', undefined, [a, b, c])])
    expect((await store.load('s')).messages).toEqual([a, b, c])
  })

  it('writes the full history after a failed append', async () => {
    const store = new JsonlSessionStore(dir)
    let fail = false
    const journal = new CheckpointJournal((id, event) => fail ? Promise.reject(new Error('disk full')) : store.append(id, event))
    const a: ModelMessage = { role: 'user', content: 'a' }
    const b: ModelMessage = { role: 'assistant', content: 'b' }
    const c: ModelMessage = { role: 'user', content: 'c' }
    await journal.write('s', undefined, [a])
    fail = true
    await expect(journal.write('s', undefined, [a, b])).rejects.toThrow('disk full')
    fail = false
    await journal.write('s', undefined, [a, b, c])
    expect((await store.load('s')).messages).toEqual([a, b, c])
  })

  it('replays legacy checkpoints without a base as a full replacement', async () => {
    const store = new JsonlSessionStore(dir)
    await store.append('s', { type: 'loop-checkpoint', messages: [{ role: 'user', content: 'old' }] })
    await store.append('s', { type: 'loop-checkpoint', messages: [{ role: 'user', content: 'new' }] })
    expect((await store.load('s')).messages).toEqual([{ role: 'user', content: 'new' }])
  })
})
