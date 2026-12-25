import { expect, it } from 'vitest'
import { parseServers, mcpTool } from '../src/index.js'
it('requires absolute executables and registers an effectful tool', () => {
  expect(() => parseServers('{"mcpServers":{"test":{"command":"node"}}}')).toThrow()
  const servers = parseServers(JSON.stringify({ mcpServers: { test: { command: process.execPath } } }))
  expect(mcpTool(servers).effect).toBe('write')
})
