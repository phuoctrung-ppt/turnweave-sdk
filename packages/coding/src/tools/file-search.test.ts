import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { settings } from '../config/settings.js'
import { fileSearchTools } from './file-search.js'
import { PolicyEngine } from '../policy/engine.js'

let root: string
// Redirect only the binary for runner failure/cancellation fixtures; normal tests
// still execute the real packaged binary, never a PATH lookup.
const runner = vi.hoisted(() => ({ path: undefined as string | undefined }))
vi.mock('@vscode/ripgrep', async importOriginal => {
  const actual = await importOriginal<typeof import('@vscode/ripgrep')>()
  return { get rgPath() { return runner.path ?? actual.rgPath } }
})
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'rg-runner-'))
})
afterEach(() => {
  runner.path = undefined
  rmSync(root, { recursive: true, force: true })
})
function fakeRg(source: string): void {
  const executable = join(root, 'rg')
  writeFileSync(executable, `#!${process.execPath}\n${source}`)
  chmodSync(executable, 0o755)
  runner.path = executable
}
function context(signal = new AbortController().signal) {
  return { sessionId: 'test', agentId: 'main', signal, policy: new PolicyEngine({ mode: 'normal', workspaceRoot: root }) }
}

describe('ripgrep execution', () => {
  it('interrupts an in-flight search when the context signal is aborted', async () => {
    const started = join(root, 'started')
    fakeRg(`require('fs').writeFileSync(${JSON.stringify(started)}, 'yes'); setTimeout(() => process.exit(0), 10000)`)
    const controller = new AbortController()
    const pending = fileSearchTools[0].execute({ query: 'needle' }, context(controller.signal))
    for (let i = 0; i < 100 && !existsSync(started); i++) await new Promise(resolve => setTimeout(resolve, 5))
    expect(existsSync(started)).toBe(true)
    controller.abort()
    const result = await pending
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('cancelled')
  }, 1500)

  it('retains diagnostic stderr from a failed search', async () => {
    fakeRg(`process.stderr.write('search diagnostic from runner'); process.exit(2)`)
    const result = await fileSearchTools[0].execute({ query: 'needle' }, context())
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.message).toContain('search diagnostic from runner')
  })

  it('excludes irrelevant extensions before scanning their content', async () => {
    writeFileSync(join(root, 'irrelevant.log'), 'needle in a long unsupported log entry\n'.repeat(500000))
    writeFileSync(join(root, 'source.ts'), 'needle in source')
    const result = await fileSearchTools[0].execute({ query: 'needle' }, context())
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.output).toBe('source.ts:1:needle in source')
  })

  it('explains how to recover when an explicit file is excluded by extension', async () => {
    writeFileSync(join(root, 'irrelevant.log'), 'needle')
    const result = await fileSearchTools[0].execute({ query: 'needle', path: 'irrelevant.log' }, context())
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.output).toContain('No matches')
      expect(result.output).toContain('literal')
      expect(result.output).toContain('semantic_search')
      expect(result.output).not.toContain('irrelevant.log:1:')
    }
  })
})

it('returns no matches when no source extensions are configured', async () => {
  const original = settings.project.extensions
  settings.project.extensions = []
  try {
    writeFileSync(join(root, 'source.ts'), 'needle')
    const result = await fileSearchTools[0].execute({ query: 'needle' }, context())
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.output).toContain('No matches')
      expect(result.output).toContain('literal')
      expect(result.output).toContain('semantic_search')
      expect(result.output).not.toContain('source.ts:1:')
    }
  } finally { settings.project.extensions = original }
})
