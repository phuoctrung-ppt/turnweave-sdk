import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createDefaultSkillRegistry } from './defaults.js'

let workspace: string

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'defaults-ws-'))
})

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(workspace, { recursive: true, force: true })
})

function writeSkill(root: string, dirName: string, name: string): void {
  const dir = join(root, dirName)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name} from project\n---\n# ${name}\n`, 'utf-8')
}

describe('createDefaultSkillRegistry', () => {
  it('đọc skill project trong .agents/skills như Claude Code', () => {
    writeSkill(join(workspace, '.agents', 'skills'), 'terminal-ui', 'terminal-ui')

    const registry = createDefaultSkillRegistry(workspace)
    const skill = registry.list().find(item => item.name === 'terminal-ui')

    expect(skill).toMatchObject({ scope: 'project', description: 'terminal-ui from project' })
  })
})

it('discovers enterprise skills only from settings and user skills from the config root', () => {
  const configRoot = join(workspace, 'configuration')
  const enterpriseDir = join(workspace, 'enterprise')
  const envDir = join(workspace, 'environment')
  writeSkill(join(configRoot, 'skills'), 'personal', 'personal')
  writeSkill(enterpriseDir, 'company', 'company')
  writeSkill(envDir, 'environment-only', 'environment-only')
  vi.stubEnv('CODING_AGENT_ENTERPRISE_SKILLS', envDir)
  const registry = createDefaultSkillRegistry(workspace, { enterpriseDir }, configRoot)
  expect(registry.list().find(item => item.name === 'personal')?.scope).toBe('user')
  expect(registry.list().find(item => item.name === 'company')?.scope).toBe('enterprise')
  expect(registry.list().some(item => item.name === 'environment-only')).toBe(false)
})
