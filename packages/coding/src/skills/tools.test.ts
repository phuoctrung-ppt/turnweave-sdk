import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { dispatchWithPermit as dispatchTool } from '../test-utils/tools.test-support.js'
import { ToolRegistry, type ToolContext, type ToolDefinition } from '../tools/registry.js'
import { PolicyEngine } from '../policy/engine.js'
import { createSkillRegistry, type SkillRegistry, type SkillRoot } from './registry.js'
import {
  createSkillTools,
  parseSkillInvocation,
  type SkillTraceEvent,
} from './tools.js'

let base: string
let bundled: string
let user: string
let project: string
let enterprise: string

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'skill-tools-'))
  bundled = join(base, 'bundled')
  user = join(base, 'user')
  project = join(base, 'project')
  enterprise = join(base, 'enterprise')
  for (const dir of [bundled, user, project, enterprise]) mkdirSync(dir, { recursive: true })
})

afterEach(() => {
  rmSync(base, { recursive: true, force: true })
})

function roots(): SkillRoot[] {
  return [
    { scope: 'bundled', path: bundled },
    { scope: 'user', path: user },
    { scope: 'project', path: project },
    { scope: 'enterprise', path: enterprise },
  ]
}

function writeSkill(
  root: string,
  dirName: string,
  name: string,
  description = `desc ${name}`,
  body = `# ${name} body\n`,
  extra = '',
): string {
  const dir = join(root, dirName)
  mkdirSync(dir, { recursive: true })
  const path = join(dir, 'SKILL.md')
  writeFileSync(path, `---\nname: ${name}\ndescription: ${description}\n${extra}---\n${body}`, 'utf-8')
  return path
}

function context(registry: SkillRegistry, mode: 'normal' | 'plan' = 'normal'): ToolContext {
  return {
    sessionId: 'session-1',
    agentId: 'main',
    policy: new PolicyEngine({ mode, workspaceRoot: base }),
    signal: new AbortController().signal,
  }
}

function tool(tools: ToolDefinition[], name: string): ToolDefinition {
  const found = tools.find(candidate => candidate.name === name)
  if (!found) throw new Error(`missing tool ${name}`)
  return found
}

describe('createSkillTools', () => {
  it('search_skills returns metadata only, excludes model-disabled skills and traces the selection', async () => {
    writeSkill(bundled, 'plan', 'plan', 'Read-only planning', '# PLAN BODY\n')
    writeSkill(bundled, 'debug', 'debug', 'Debug failures', '# DEBUG BODY\n')
    writeSkill(bundled, 'hidden', 'hidden', 'Hidden planning', '# HIDDEN BODY\n', 'disable-model-invocation: true\n')

    const trace: SkillTraceEvent[] = []
    const registry = createSkillRegistry({ roots: roots() })
    const tools = createSkillTools({ registry, trace: event => trace.push(event) })

    const result = await tool(tools, 'search_skills').execute({ query: 'planning' }, context(registry))
    expect(result.ok).toBe(true)
    if (!result.ok) return

    expect(result.output).toContain('plan')
    expect(result.output).toContain('Read-only planning')
    expect(result.output).not.toContain('hidden')
    expect(result.output).not.toContain('PLAN BODY')
    expect(result.output).not.toContain('DEBUG BODY')
    expect(trace).toMatchObject([{ action: 'search', outcome: 'ok', matched: ['plan'] }])
  })

  it('does not let model-disabled skills crowd eligible skills out of the result cap', async () => {
    for (let index = 0; index < 8; index++) {
      writeSkill(
        bundled,
        `hidden-${index}`,
        `hidden-${index}`,
        'Planning helper',
        '# HIDDEN\n',
        'disable-model-invocation: true\n',
      )
    }
    writeSkill(bundled, 'visible', 'visible', 'Planning helper', '# VISIBLE BODY\n')

    const registry = createSkillRegistry({ roots: roots() })
    const tools = createSkillTools({ registry })
    const result = await tool(tools, 'search_skills').execute({ query: 'planning' }, context(registry))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.output).toContain('visible')
    expect(result.output).not.toContain('hidden-')
  })

  it('search_skills returns an empty result without failing the agent loop', async () => {
    writeSkill(bundled, 'plan', 'plan', 'Read-only planning', '# PLAN BODY\n')
    const registry = createSkillRegistry({ roots: roots() })
    const tools = createSkillTools({ registry })

    const result = await tool(tools, 'search_skills').execute({ query: 'nothing-matches' }, context(registry))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.output).toMatch(/no matching skills/i)
  })

  it('load_skill puts only the selected body into context', async () => {
    writeSkill(bundled, 'plan', 'plan', 'Read-only planning', '# PLAN BODY\n')
    writeSkill(bundled, 'debug', 'debug', 'Debug failures', '# DEBUG BODY\n')

    const trace: SkillTraceEvent[] = []
    const registry = createSkillRegistry({ roots: roots() })
    const tools = createSkillTools({ registry, trace: event => trace.push(event) })

    const plan = await tool(tools, 'load_skill').execute({ name: 'plan' }, context(registry))
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.output).toContain('PLAN BODY')
    expect(plan.output).not.toContain('DEBUG BODY')

    const debug = await tool(tools, 'load_skill').execute({ name: 'debug' }, context(registry))
    expect(debug.ok).toBe(true)
    if (!debug.ok) return
    expect(debug.output).toContain('DEBUG BODY')
    expect(debug.output).not.toContain('PLAN BODY')

    expect(trace).toMatchObject([
      { action: 'load', outcome: 'ok', skill: { name: 'plan', qualifiedName: 'plan', scope: 'bundled' } },
      { action: 'load', outcome: 'ok', skill: { name: 'debug', qualifiedName: 'debug', scope: 'bundled' } },
    ])
  })

  it('load_skill resolves references inside the skill root and rejects traversal', async () => {
    const dir = join(bundled, 'plan')
    mkdirSync(join(dir, 'references'), { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), '---\nname: plan\ndescription: Read-only planning\n---\n# PLAN BODY\n', 'utf-8')
    writeFileSync(join(dir, 'references', 'guide.md'), 'GUIDE CONTENT', 'utf-8')
    writeFileSync(join(base, 'outside.md'), 'OUTSIDE SECRET', 'utf-8')
    symlinkSync(join(base, 'outside.md'), join(dir, 'linked.md'))

    const registry = createSkillRegistry({ roots: roots() })
    const tools = createSkillTools({ registry })

    const reference = await tool(tools, 'load_skill').execute(
      { name: 'plan', reference: 'references/guide.md' },
      context(registry),
    )
    expect(reference.ok).toBe(true)
    if (!reference.ok) return
    expect(reference.output).toContain('GUIDE CONTENT')
    expect(reference.output).not.toContain('PLAN BODY')

    for (const path of ['../outside.md', join(base, 'outside.md'), 'linked.md', 'missing.md']) {
      const denied = await tool(tools, 'load_skill').execute({ name: 'plan', reference: path }, context(registry))
      expect(denied.ok).toBe(false)
      if (denied.ok) continue
      expect(denied.error.message).toMatch(/reference|traversal|invalid/i)
      expect(denied.error.message).not.toContain('OUTSIDE SECRET')
    }
  })

  it('load_skill denies model-disabled skills and reports unknown skills as structured errors', async () => {
    writeSkill(bundled, 'hidden', 'hidden', 'Hidden skill', '# HIDDEN BODY\n', 'disable-model-invocation: true\n')

    const trace: SkillTraceEvent[] = []
    const registry = createSkillRegistry({ roots: roots() })
    const tools = createSkillTools({ registry, trace: event => trace.push(event) })

    const denied = await tool(tools, 'load_skill').execute({ name: 'hidden' }, context(registry))
    expect(denied.ok).toBe(false)
    if (denied.ok) return
    expect(denied.error.code).toBe('denied')
    expect(denied.error.message).toMatch(/disable-model-invocation|invoke it directly/i)
    expect(denied.error.message).not.toContain('HIDDEN BODY')

    const missing = await tool(tools, 'load_skill').execute({ name: 'missing' }, context(registry))
    expect(missing.ok).toBe(false)
    if (missing.ok) return
    expect(missing.error.code).toBe('not_found')

    expect(trace).toMatchObject([
      { action: 'load', outcome: 'denied' },
      { action: 'load', outcome: 'not_found' },
    ])
  })

  it('skill allowed-tools never grants policy permissions', async () => {
    writeSkill(
      bundled,
      'writer',
      'writer',
      'Writes files',
      '# WRITER BODY\n',
      'allowed-tools: write_file, run_command\n',
    )

    const registry = createSkillRegistry({ roots: roots() })
    const skillTools = createSkillTools({ registry })
    const loaded = await tool(skillTools, 'load_skill').execute({ name: 'writer' }, context(registry, 'plan'))
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) return
    expect(loaded.output).toContain('write_file')
    expect(loaded.output).toMatch(/grants no permission|metadata/i)

    const registryWithWrite = new ToolRegistry()
    for (const definition of skillTools) registryWithWrite.register(definition)
    registryWithWrite.register({
      name: 'write_file',
      description: 'write',
      inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      effect: 'write',
      async execute() {
        throw new Error('write_file must not run in plan mode')
      },
    })

    const result = await dispatchTool(
      registryWithWrite,
      { id: 'call-1', name: 'write_file', arguments: { path: 'x.ts' } },
      context(registry, 'plan'),
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe('denied')
  })
})

describe('parseSkillInvocation', () => {
  it('invokes the exact skill name even when another description is similar', () => {
    writeSkill(bundled, 'plan', 'plan', 'Planning helper', '# PLAN\n')
    writeSkill(bundled, 'plan-helper', 'plan-helper', 'Plan and planning helper', '# HELPER\n')

    const registry = createSkillRegistry({ roots: roots() })
    expect(parseSkillInvocation(registry, '/plan fix the bug')).toMatchObject({
      ok: true,
      args: 'fix the bug',
      skill: { name: 'plan', qualifiedName: 'plan' },
    })
  })

  it('honors user-invocable and allows direct invocation of model-disabled skills', () => {
    writeSkill(bundled, 'manual', 'manual', 'Manual only', '# MANUAL\n', 'user-invocable: false\n')
    writeSkill(bundled, 'direct', 'direct', 'Direct only', '# DIRECT\n', 'disable-model-invocation: true\n')

    const registry = createSkillRegistry({ roots: roots() })
    expect(parseSkillInvocation(registry, '/manual')).toMatchObject({ ok: false })
    expect(parseSkillInvocation(registry, '/direct')).toMatchObject({
      ok: true,
      skill: { name: 'direct' },
    })
    expect(parseSkillInvocation(registry, '/missing')).toMatchObject({ ok: false })
    expect(parseSkillInvocation(registry, 'not a slash command')).toMatchObject({ ok: false })
  })
})
