import { afterEach, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDefaultAgentRegistry } from './loader.js'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
it('loads user agent definitions from the configured root and keeps workspace precedence', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-loader-'))
  roots.push(dir)
  const configRoot = join(dir, 'configuration')
  const workspace = join(dir, 'workspace')
  for (const [root, description] of [[join(configRoot, 'agents'), 'user definition'], [join(workspace, '.agents', 'agents'), 'workspace definition']]) {
    mkdirSync(root, { recursive: true })
    writeFileSync(join(root, 'custom.md'), `---\nname: custom\ndescription: ${description}\n---\nPrompt`)
  }
  writeFileSync(join(configRoot, 'agents', 'user-only.md'), '---\nname: user-only\ndescription: configured user root\n---\nUser prompt')
  const registry = createDefaultAgentRegistry(workspace, configRoot)
  expect(registry.get('user-only')?.description).toBe('configured user root')
  expect(registry.get('custom')?.description).toBe('workspace definition')
})
