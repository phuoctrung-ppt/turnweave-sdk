import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileSearchTools } from './file-search.js'
import { PolicyEngine } from '../policy/engine.js'
import { PersistentSearchClient } from '../code-search/persistent-client.js'

let directory: string, root: string
const live = () => new AbortController().signal
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'bundled-rg-'))
  root = join(directory, 'repo')
  await mkdir(root)
  const emptyPath = join(directory, 'empty-path')
  await mkdir(emptyPath)
  vi.stubEnv('PATH', emptyPath)
  await writeFile(join(root, 'bank.ts'), 'export function transferFunds() { return "needle" }\n')
  await writeFile(join(root, '.hidden.ts'), 'export function hiddenBalance() { return "needle" }\n')
  await writeFile(join(root, 'ignored.ts'), 'export function ignoredBalance() { return "needle" }\n')
  await writeFile(join(root, '.gitignore'), 'ignored.ts\n')
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(directory, { recursive: true, force: true })
})

it.each([
  ['search_code', { query: 'needle' }],
  ['glob_files', { pattern: '*.ts' }],
] as const)('%s works without system ripgrep and preserves hidden/ignored file behavior', async (name, input) => {
  const tool = fileSearchTools.find(tool => tool.name === name)!
  const result = await tool.execute(input, {
    sessionId: 'test', agentId: 'main', signal: live(),
    policy: new PolicyEngine({ mode: 'normal', workspaceRoot: root }),
  })
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error(result.error.message)
  expect(result.output).toContain('bank.ts')
  expect(result.output).toContain('.hidden.ts')
  expect(result.output).not.toContain('ignored.ts')
})

it('indexes and retrieves symbols in the persistent worker without system ripgrep', async () => {
  const client = new PersistentSearchClient({ workspaceRoot: root, cacheRoot: join(directory, 'cache'), ignore: [] }, () => {})
  try {
    expect(await client.request({ operation: 'build', embeddings: false }, live())).toMatchObject({ indexed: true, files: 2, symbols: 2 })
    expect(await client.request({ operation: 'search', options: { query: 'transferFunds' } }, live())).toMatchObject({
      mode: 'lexical', hits: [{ symbol: { name: 'transferFunds', path: 'bank.ts' } }],
    })
  } finally { await client.close() }
})
