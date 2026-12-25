import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileTools } from './file-tools.js'
import { ToolRegistry } from './registry.js'
import { dispatchWithPermit as dispatchTool } from '../test-utils/tools.test-support.js'
import { PolicyEngine } from '../policy/engine.js'
import { applyCliOverrides, userConfigDir } from '../config/settings.js'
import { semanticSearchTool } from './semantic-search.js'

let dir: string, root: string, previousConfigDir: string
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'semantic-tool-')); root = join(dir, 'repo'); await mkdir(root); previousConfigDir = userConfigDir(); applyCliOverrides({ configDir: join(dir, 'config') }) })
afterEach(async () => { applyCliOverrides({ configDir: previousConfigDir }); vi.unstubAllEnvs(); await rm(dir, { recursive: true, force: true }) })
function context(signal = new AbortController().signal) { return { sessionId: 's', agentId: 'main', policy: new PolicyEngine({ mode: 'plan', workspaceRoot: root }), signal } }

describe('semantic_search integration', () => {
  it('registers as a builtin read-only tool for main and read-only children', () => {
    expect(fileTools.find(tool => tool.name === 'semantic_search')).toBe(semanticSearchTool)
    expect(semanticSearchTool.effect).toBe('read')
  })
  it('returns source locations from a real AST worker without writing files in plan mode', async () => {
    await writeFile(join(root, 'source.ts'), '/** Validates the account balance. */\nexport function validateBalance() { return 42 }')
    const registry = new ToolRegistry(); registry.register(semanticSearchTool)
    const result = await dispatchTool(registry, { id: 'lookup', name: 'semantic_search', arguments: { query: 'validateBalance' } }, context())
    expect(result).toMatchObject({ ok: true, output: expect.stringContaining('source.ts:2-2') })
    if (result.ok) expect(result.output).toContain('validateBalance')
    await expect(readFile(join(dir, 'config', 'code-index'))).rejects.toMatchObject({ code: 'ENOENT' })
  }, 10000)
  it('blocks workspace escapes before spawning workers and rejects invalid bounds', async () => {
    const registry = new ToolRegistry(); registry.register(semanticSearchTool)
    expect(await dispatchTool(registry, { id: 'escape', name: 'semantic_search', arguments: { query: 'query', path: '../' } }, context())).toMatchObject({ ok: false, error: { code: 'denied' } })
    expect(await semanticSearchTool.execute({ query: 'query', limit: 0 }, context())).toMatchObject({ ok: false, error: { code: 'invalid_input' } })
  })
  it('cancels the actual worker and returns bounded control to the caller', async () => {
    const controller = new AbortController()
    const pending = semanticSearchTool.execute({ query: 'something' }, context(controller.signal))
    controller.abort()
    await expect(pending).resolves.toMatchObject({ ok: false, error: { code: 'cancelled' } })
  })
})
