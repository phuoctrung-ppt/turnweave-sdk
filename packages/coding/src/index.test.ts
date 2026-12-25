import { expect, it } from 'vitest'
import * as sdk from './index.js'

it('exports the public runtime API', () => {
  const runtimeExports = [
    'Session',
    'Agent',
    'ProviderError',
    'JsonlSessionStore',
    'createAdapter',
    'catalogEntries',
    'ToolRegistry',
    'fileTools',
    'shellTools',
    'PolicyEngine',
    'createDefaultSkillRegistry',
    'bootstrapSettings',
    'loadConfig',
  ] as const
  for (const name of runtimeExports) expect(sdk[name], name).toBeDefined()
})
