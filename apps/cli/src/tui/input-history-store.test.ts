import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { appendInputHistory, loadInputHistory, looksSensitive, saveInputHistory } from './input-history-store.js'

let dir: string
let file: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'history-'))
  file = join(dir, 'history.json')
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('input history store', () => {
  it('flags prompts that look like credentials', () => {
    for (const text of ['export OPENAI_API_KEY=sk-abcdefghijklmnopqrstuv', 'use token ghp_abcdefghijklmnopqrstuvwxyz0123', 'password: hunter22', 'curl -H "Authorization: Bearer abcdefghijklmnopqrstu"', 'git clone https://user:pass@host/repo', '-----BEGIN RSA PRIVATE KEY-----', 'AKIAABCDEFGHIJKLMNOP']) {
      expect(looksSensitive(text), text).toBe(true)
    }
    for (const text of ['fix the login bug', 'refactor token parsing in lexer.ts', 'add password reset page']) {
      expect(looksSensitive(text), text).toBe(false)
    }
  })

  it('never writes sensitive prompts and drops them from old files on load', async () => {
    await appendInputHistory('fix bug', file)
    await appendInputHistory('API_KEY=sk-abcdefghijklmnopqrstuv', file)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(['fix bug'])
    writeFileSync(file, JSON.stringify(['a', 'token=supersecretvalue']))
    expect(await loadInputHistory(file)).toEqual(['a'])
  })

  it('serializes concurrent appends without losing entries or leaving temp files', async () => {
    await Promise.all(Array.from({ length: 20 }, (_, index) => appendInputHistory(`prompt ${index}`, file)))
    expect(await loadInputHistory(file)).toEqual(Array.from({ length: 20 }, (_, index) => `prompt ${index}`))
    expect(readdirSync(dir)).toEqual(['history.json'])
  })

  it('keeps entries another instance wrote since this one loaded', async () => {
    await saveInputHistory(['mine'], file)
    writeFileSync(file, JSON.stringify(['mine', 'other instance']))
    await appendInputHistory('mine again', file)
    expect(await loadInputHistory(file)).toEqual(['mine', 'other instance', 'mine again'])
  })

  it('treats a corrupt file as empty and recovers on the next write', async () => {
    writeFileSync(file, '["trunc')
    expect(await loadInputHistory(file)).toEqual([])
    await appendInputHistory('next', file)
    expect(await loadInputHistory(file)).toEqual(['next'])
  })
})
