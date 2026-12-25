import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createSkillRegistry, type SkillRegistry } from '../skills/registry.js'
import type { SkillTraceEvent } from '../skills/tools.js'
import { ImplementationLedger, createWorkflowDispatcher } from './workflows.js'

let base: string
let root: string

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'workflow-test-'))
  root = join(base, 'bundled')
  mkdirSync(root, { recursive: true })
})

afterEach(() => {
  rmSync(base, { recursive: true, force: true })
})

function writeSkill(
  dirName: string,
  name: string,
  description: string,
  body: string,
  extra = '',
): void {
  const dir = join(root, dirName)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${description}\n${extra}---\n${body}`,
    'utf-8',
  )
}

function registry(): SkillRegistry {
  return createSkillRegistry({ roots: [{ scope: 'bundled', path: root }] })
}

function workflowSkills(): SkillRegistry {
  writeSkill(
    'plan',
    'plan',
    'Read-only planning workflow',
    '# PLAN BODY\nReturn a plan with acceptance criteria.\n',
    'disable-model-invocation: true\n',
  )
  writeSkill(
    'implement',
    'implement',
    'Implement a specified plan task and record verification',
    '# IMPLEMENT BODY\nKeep the task linked to verification evidence.\n',
    'disable-model-invocation: true\n',
  )
  return registry()
}

describe('workflow dispatcher', () => {
  it('dispatches /plan to the exact skill and forces read-only mode', () => {
    writeSkill('plan', 'plan', 'Read-only planning workflow', '# PLAN BODY\n')
    writeSkill('plan-helper', 'plan-helper', 'Plan and planning helper', '# HELPER BODY\n')

    const trace: SkillTraceEvent[] = []
    const dispatcher = createWorkflowDispatcher({
      registry: registry(),
      trace: event => trace.push(event),
    })

    const result = dispatcher.dispatch('/plan add a cache layer')

    expect(result.kind).toBe('workflow')
    if (result.kind !== 'workflow') return
    expect(result.invocation).toMatchObject({
      workflow: 'plan',
      mode: 'plan',
      args: 'add a cache layer',
      skill: { name: 'plan', qualifiedName: 'plan' },
    })
    expect(result.invocation.prompt).toContain('PLAN BODY')
    expect(result.invocation.prompt).not.toContain('HELPER BODY')
    expect(result.invocation.prompt).toContain(JSON.stringify('add a cache layer'))
    expect(result.invocation.prompt).toMatch(/chỉ đọc|read-only/i)
    expect(trace).toMatchObject([{ action: 'load', outcome: 'ok', skill: { name: 'plan' } }])
  })

  it('passes slash arguments as data and never interpolates them into a shell command', () => {
    writeSkill('plan', 'plan', 'Read-only planning workflow', '# PLAN BODY\n')
    const dispatcher = createWorkflowDispatcher({ registry: registry() })
    const args = '$(touch pwned) && echo "hello; rm -rf /"'

    const result = dispatcher.dispatch(`/plan ${args}`)

    expect(result.kind).toBe('workflow')
    if (result.kind !== 'workflow') return
    expect(result.invocation.args).toBe(args)
    expect(result.invocation.prompt).toContain(JSON.stringify(args))
    expect(existsSync(join(base, 'pwned'))).toBe(false)
  })

  it('loads an explicitly installed brainstorming skill through the generic skill path', () => {
    writeSkill('brainstorming', 'brainstorming', 'Compare options', '# BRAINSTORM BODY\nCompare options.\n')
    const dispatcher = createWorkflowDispatcher({ registry: registry() })

    const result = dispatcher.dispatch('/brainstorming compare queue designs')

    expect(result.kind).toBe('workflow')
    if (result.kind !== 'workflow') return
    expect(result.invocation).toMatchObject({ workflow: 'brainstorming', mode: 'normal' })
    expect(result.invocation.prompt).toContain('=== Skill: /brainstorming (direct invocation) ===')
    expect(result.invocation.prompt).toContain('BRAINSTORM BODY')
    expect(result.invocation.prompt).toMatch(/phương án|options/i)
  })

  it('/implement requires a task id and keeps verification evidence linked to that task', () => {
    const dispatcher = createWorkflowDispatcher({ registry: workflowSkills() })

    expect(dispatcher.dispatch('/implement')).toMatchObject({ kind: 'error', workflow: 'implement' })
    expect(dispatcher.dispatch('/implement do the thing')).toMatchObject({ kind: 'error', workflow: 'implement' })

    const first = dispatcher.dispatch('/implement T15 docs/superpowers/plans/2026-11-26-keelson.md')
    expect(first.kind).toBe('workflow')
    if (first.kind !== 'workflow') return
    expect(first.invocation).toMatchObject({
      workflow: 'implement',
      mode: 'normal',
      task: { id: 'T15', planRef: 'docs/superpowers/plans/2026-11-26-keelson.md' },
    })
    expect(first.invocation.prompt).toContain('T15')
    expect(first.invocation.prompt).toMatch(/no verification|not verified|no evidence/i)

    dispatcher.ledger.record({
      taskId: 'T15',
      command: 'npm test',
      success: true,
      output: '42 passed',
      recordedAt: '2026-11-27T00:00:00.000Z',
    })

    const second = dispatcher.dispatch('/implement T15')
    expect(second.kind).toBe('workflow')
    if (second.kind !== 'workflow') return
    expect(second.invocation.prompt).toContain('npm test')
    expect(second.invocation.prompt).toContain('42 passed')
    expect(second.invocation.prompt).toMatch(/pass|thành công|exit 0/i)
  })

  it('does not treat unknown slash commands or plain chat as skills', () => {
    const dispatcher = createWorkflowDispatcher({ registry: registry() })

    expect(dispatcher.dispatch('/model qwen')).toEqual({ kind: 'not_workflow' })
    expect(dispatcher.dispatch('plain chat')).toEqual({ kind: 'not_workflow' })
  })

  it('invokes any user-invocable skill directly with its body and arguments as data', () => {
    writeSkill('debug', 'debug', 'Debug failures', '# DEBUG BODY\nReproduce first.\n')
    const trace: SkillTraceEvent[] = []
    const dispatcher = createWorkflowDispatcher({ registry: registry(), trace: event => trace.push(event) })

    const result = dispatcher.dispatch('/debug crash khi khởi động')

    expect(result.kind).toBe('workflow')
    if (result.kind !== 'workflow') return
    expect(result.invocation).toMatchObject({
      workflow: 'debug',
      mode: 'normal',
      args: 'crash khi khởi động',
      skill: { name: 'debug', qualifiedName: 'debug' },
    })
    expect(result.invocation.prompt).toContain('DEBUG BODY')
    expect(result.invocation.prompt).toContain(JSON.stringify('crash khi khởi động'))
    expect(result.invocation.prompt).toMatch(/fully loaded.*no need to call search_skills/)
    expect(trace).toMatchObject([{ action: 'load', outcome: 'ok', skill: { name: 'debug' } }])
  })

  it('loads the extended base skill before a /designer skill that extends it', () => {
    writeSkill('design', 'design', 'ui rules', '# DESIGN BODY\n')
    writeSkill('designer', 'designer', 'brand rules', '# DESIGNER BODY\n', 'extends: design\n')
    const events: SkillTraceEvent[] = []
    const dispatch = createWorkflowDispatcher({ registry: registry(), trace: event => events.push(event) }).dispatch('/designer login page')

    expect(dispatch.kind).toBe('workflow')
    if (dispatch.kind !== 'workflow') return
    const prompt = dispatch.invocation.prompt
    expect(prompt.indexOf('# DESIGN BODY')).toBeGreaterThan(-1)
    expect(prompt.indexOf('# DESIGN BODY')).toBeLessThan(prompt.indexOf('# DESIGNER BODY'))
    expect(events.filter(event => event.action === 'load').map(event => event.skill?.name)).toEqual(['design', 'designer'])
  })

  it('includes extending skills when /design is invoked', () => {
    writeSkill('design', 'design', 'ui rules', '# DESIGN BODY\n')
    writeSkill('designer', 'designer', 'brand rules', '# DESIGNER BODY\n', 'extends: design\n')
    const dispatch = createWorkflowDispatcher({ registry: registry() }).dispatch('/design')

    expect(dispatch.kind === 'workflow' && dispatch.invocation.prompt).toContain('# DESIGNER BODY')
  })

  it('invokes a skill whose extends target is missing with its own body only', () => {
    writeSkill('orphan', 'orphan', 'alone', '# ORPHAN BODY\n', 'extends: missing\n')
    const dispatch = createWorkflowDispatcher({ registry: registry() }).dispatch('/orphan')

    expect(dispatch.kind).toBe('workflow')
    if (dispatch.kind !== 'workflow') return
    expect(dispatch.invocation.prompt).toContain('# ORPHAN BODY')
    expect(dispatch.invocation.prompt).not.toContain('## Skill:')
  })

  it('invokes a user-invocable skill without arguments', () => {
    writeSkill('debug', 'debug', 'Debug failures', '# DEBUG BODY\n')
    const dispatcher = createWorkflowDispatcher({ registry: registry() })

    expect(dispatcher.dispatch('/debug')).toMatchObject({ kind: 'workflow', invocation: { args: '' } })
  })

  it('reports why a skill marked user-invocable: false cannot be called directly', () => {
    writeSkill('manual', 'manual', 'Manual only', '# MANUAL\n', 'user-invocable: false\n')
    const dispatcher = createWorkflowDispatcher({ registry: registry() })

    const result = dispatcher.dispatch('/manual')
    expect(result).toMatchObject({ kind: 'error', workflow: 'manual' })
    expect(result.kind === 'error' && result.message).toMatch(/user-invocable: false/)
  })

  it('reports a structured error when a workflow skill is missing', () => {
    const dispatcher = createWorkflowDispatcher({ registry: registry() })
    expect(dispatcher.dispatch('/plan anything')).toMatchObject({ kind: 'error', workflow: 'plan' })
  })

  it('does not import or call a shell to handle arguments', () => {
    const source = readFileSync(new URL('./workflows.ts', import.meta.url), 'utf-8')
    expect(source).not.toMatch(/child_process|execSync|spawnSync|execFileSync/)
  })
})

describe('ImplementationLedger', () => {
  it('keeps evidence per task and summarizes the latest results', () => {
    const ledger = new ImplementationLedger()
    ledger.record({
      taskId: 'T15',
      command: 'npm test',
      success: true,
      output: 'all good',
      recordedAt: '2026-11-27T00:00:00.000Z',
    })
    ledger.record({
      taskId: 'T16',
      command: 'npm run build',
      success: false,
      output: 'type error',
      recordedAt: '2026-11-27T00:01:00.000Z',
    })

    expect(ledger.list('T15')).toHaveLength(1)
    expect(ledger.summary('T15').join('\n')).toMatch(/npm test.*pass/i)
    expect(ledger.summary('T16').join('\n')).toMatch(/npm run build.*fail/i)
    expect(ledger.summary('missing')).toEqual([])
  })
})

it('does not reserve the removed brainstorming workflow when no such skill is installed', () => {
  const dispatcher = createWorkflowDispatcher({ registry: registry() })
  expect(dispatcher.dispatch('/brainstorming compare queue designs')).toEqual({ kind: 'not_workflow' })
})
