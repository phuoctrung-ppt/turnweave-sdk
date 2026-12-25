import { afterEach, expect, it } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { detectLspServers, resolveLspServers } from './detect.js'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function bin(names: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'lsp-detect-'))
  roots.push(dir)
  for (const name of names) {
    const file = join(dir, process.platform === 'win32' ? `${name}.cmd` : name)
    writeFileSync(file, '')
    chmodSync(file, 0o755)
  }
  return dir
}

it('finds known language servers on PATH and returns absolute commands', () => {
  const dir = bin(['typescript-language-server', 'gopls'])
  const servers = detectLspServers({ path: dir, platform: process.platform })
  expect(servers.map(server => server.id)).toEqual(['typescript', 'go'])
  const typescript = servers[0]
  expect(typescript.command.startsWith(dir)).toBe(true)
  expect(typescript.args).toEqual(['--stdio'])
  expect(typescript.languages).toEqual(['typescript', 'javascript'])
})

it('uses the first PATH entry that has the server and skips empty or relative entries', () => {
  const first = bin(['pyright-langserver'])
  const second = bin(['pyright-langserver'])
  const servers = detectLspServers({ path: ['', 'relative/bin', first, second].join(delimiter), platform: process.platform })
  expect(servers).toHaveLength(1)
  expect(servers[0].command.startsWith(first)).toBe(true)
})

it('ignores directories and, on POSIX, files that are not executable', () => {
  const dir = bin([])
  mkdirSync(join(dir, 'gopls'))
  if (process.platform !== 'win32') {
    writeFileSync(join(dir, 'rust-analyzer'), '')
    chmodSync(join(dir, 'rust-analyzer'), 0o644)
  }
  expect(detectLspServers({ path: dir, platform: process.platform })).toEqual([])
})

it('returns nothing without a PATH', () => {
  expect(detectLspServers({ path: undefined, platform: process.platform })).toEqual([])
})

it('prefers explicitly configured servers and only detects when enabled without servers', () => {
  const dir = bin(['gopls'])
  const configured = [{ id: 'custom', command: '/opt/ls', args: [], languages: ['go'] }]
  expect(resolveLspServers({ enabled: true, servers: configured }, { path: dir, platform: process.platform })).toEqual(configured)
  expect(resolveLspServers({ enabled: false, servers: [] }, { path: dir, platform: process.platform })).toEqual([])
  expect(resolveLspServers({ enabled: true, servers: [] }, { path: dir, platform: process.platform }).map(server => server.id)).toEqual(['go'])
})
