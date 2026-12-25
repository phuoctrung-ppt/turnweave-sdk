import { expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyCliOverrides, userConfigDir } from '../config/settings.js'
import { loadMcpServerConfigs } from './config.js'

it('loads user MCP servers under the explicitly selected config directory', () => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-config-root-'))
  const config = join(root, 'config'), project = join(root, 'project')
  mkdirSync(config); mkdirSync(project)
  const previous = userConfigDir()
  try {
    writeFileSync(join(config, 'mcp.json'), JSON.stringify({ mcpServers: { selected: { command: 'selected-fixture', args: ['one'] } } }))
    applyCliOverrides({ configDir: config })
    expect(loadMcpServerConfigs(project)).toContainEqual(expect.objectContaining({ id: 'selected', command: 'selected-fixture', args: ['one'] }))
  } finally { applyCliOverrides({ configDir: previous }); rmSync(root, { recursive: true, force: true }) }
})
