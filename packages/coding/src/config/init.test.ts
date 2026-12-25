import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { initUserConfig } from './init.js'
import { loadConfig } from './loader.js'

describe('initUserConfig', () => {
  it('tạo file mẫu với quyền owner-only khi chưa có file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'init-'))
    const path = join(dir, 'config.json')
    expect(initUserConfig(path)).toEqual({ status: 'created', path })
    expect(statSync(path).mode & 0o777).toBe(0o600)
    const parsed = JSON.parse(readFileSync(path, 'utf-8'))
    expect(parsed).toMatchObject({
      schemaVersion: 1,
      provider: 'ollama',
      ollama: { host: 'http://localhost:11434', model: 'fullstack-dev', embedModel: 'nomic-embed-text' },
      providers: {},
      safety: { requireConfirm: true },
      agent: { contextWindow: 1000000 },
      context: { promptCache: 'off', summaryTokens: 2000, recentTokens: 8000, llmSummary: false },
      codeSearch: { backend: 'embedded', download: true, autoIndex: true, autoRetrieve: true },
      skills: {},
      ui: { screenReader: false },
      lsp: { enabled: false },
    })
    expect(parsed.project.ignore).toContain('node_modules')
    expect(parsed.project.extensions).toContain('.ts')
    expect(parsed.project.dir).toBeUndefined()
  })

  it('không ghi đè file đang tồn tại', () => {
    const dir = mkdtempSync(join(tmpdir(), 'init-'))
    const path = join(dir, 'config.json')
    writeFileSync(path, JSON.stringify({ schemaVersion: 1, provider: 'ollama' }), { mode: 0o600 })
    expect(initUserConfig(path).status).toBe('exists')
    expect(JSON.parse(readFileSync(path, 'utf-8'))).toEqual({ schemaVersion: 1, provider: 'ollama' })
  })

  it('file mẫu hợp lệ với loader', () => {
    const dir = mkdtempSync(join(tmpdir(), 'init-'))
    initUserConfig(join(dir, 'config.json'))
    const settings = loadConfig({ cwd: dir, userConfigDir: dir, trustStorePath: join(dir, 'trust.json') })
    expect(settings.activeProvider).toBe('ollama')
  })
})
