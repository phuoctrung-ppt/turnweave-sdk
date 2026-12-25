import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from './loader.js'
import { parseConfigFile } from './schema.js'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

it('keeps prompt caching off by default and enables Anthropic only from user config', () => {
  const root = mkdtempSync(join(tmpdir(), 'prompt-cache-config-'))
  roots.push(root)
  const user = join(root, 'user')
  const project = join(root, 'project')
  mkdirSync(user)
  mkdirSync(project)
  const options = { cwd: project, userConfigDir: user, trustStorePath: join(user, 'trust.json') }

  expect(loadConfig(options).context).toMatchObject({
    promptCache: 'off', summaryTokens: 2000, recentTokens: 8000, llmSummary: false,
  })
  writeFileSync(join(user, 'config.json'), JSON.stringify({ schemaVersion: 1, context: {
    promptCache: 'anthropic', summaryTokens: 1200, recentTokens: 4000, llmSummary: true,
  } }))
  expect(loadConfig(options).context).toEqual({
    promptCache: 'anthropic', summaryTokens: 1200, recentTokens: 4000, llmSummary: true,
  })
})

it('rejects prompt-cache settings from project config and rejects unsupported modes', () => {
  expect(() => parseConfigFile({ schemaVersion: 1, context: { promptCache: 'anthropic' } }, 'project.json', 'project'))
    .toThrow(/context/)
  expect(() => parseConfigFile({ schemaVersion: 1, context: { promptCache: 'openai' } }, 'user.json', 'user'))
    .toThrow(/context\.promptCache/)
  expect(() => parseConfigFile({ schemaVersion: 1, context: { summaryTokens: 0 } }, 'user.json', 'user'))
    .toThrow(/context\.summaryTokens/)
  expect(() => parseConfigFile({ schemaVersion: 1, context: { recentTokens: -1 } }, 'user.json', 'user'))
    .toThrow(/context\.recentTokens/)
  expect(() => parseConfigFile({ schemaVersion: 1, context: { llmSummary: 'yes' } }, 'user.json', 'user'))
    .toThrow(/context\.llmSummary/)
})
