import { lifecycleControlEvents } from '../test-utils/lifecycle.test-support.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Agent } from './core.js'
import type { ModelEvent, ModelRequest, ProviderAdapter } from '../contracts/model.js'
import { createSkillRegistry, type SkillRegistry } from '../skills/registry.js'

class ScriptedProvider implements ProviderAdapter {
  readonly requests: ModelRequest[] = []

  constructor(private readonly turns: ModelEvent[][]) {}

  async *stream(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelEvent> {
    const control = lifecycleControlEvents(request); if (control) { yield* control; return }

    this.requests.push(structuredClone(request))
    signal.throwIfAborted()
    for (const event of this.turns.shift() ?? [{ type: 'end' as const }]) yield event
  }
}

function text(content: string): ModelEvent[] {
  return [{ type: 'text-delta', text: content }, { type: 'end' }]
}

function toolCall(id: string, name: string, args: Record<string, unknown>): ModelEvent[] {
  return [
    { type: 'tool-call-delta', id, name, argumentsDelta: JSON.stringify(args) },
    { type: 'end' },
  ]
}

let base: string
let workspace: string
let skillsRoot: string

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'agent-mode-'))
  workspace = join(base, 'workspace')
  skillsRoot = join(base, 'skills')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(skillsRoot, { recursive: true })
})

afterEach(() => {
  rmSync(base, { recursive: true, force: true })
})

function writeSkill(dirName: string, name: string, extra = ''): void {
  const dir = join(skillsRoot, dirName)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${name} workflow\n${extra}---\n# ${name.toUpperCase()} BODY\n`,
    'utf-8',
  )
}

function registry(): SkillRegistry {
  writeSkill('plan', 'plan', 'disable-model-invocation: true\n')
  writeSkill('implement', 'implement', 'disable-model-invocation: true\n')
  return createSkillRegistry({ roots: [{ scope: 'bundled', path: skillsRoot }] })
}

describe('Agent policy mode and skills', () => {
  it('plan mode blocks write tools before approval and reflects the rule in the system prompt', async () => {
    const provider = new ScriptedProvider([
      toolCall('w1', 'write_file', { path: 'blocked.txt', content: 'x' }),
      text('kế hoạch xong'),
    ])
    const approve = vi.fn(async () => true)
    const agent = new Agent(provider, {
      model: 'fake',
      workspaceRoot: workspace,
      mode: 'plan',
      skills: { registry: registry() },
      approveToolCall: approve,
    })

    const result = await agent.chat('write a file')

    expect(existsSync(join(workspace, 'blocked.txt'))).toBe(false)
    expect(approve).not.toHaveBeenCalled()
    expect(result.toolCallCount).toBe(1)
    expect(provider.requests[0].messages[0]).toMatchObject({ role: 'system' })
    expect(String(provider.requests[0].messages[0].content)).toMatch(/PLAN MODE/)
    expect(provider.requests[1].messages.find(message => message.role === 'tool')).toMatchObject({
      content: expect.stringContaining('denied'),
    })
  })

  it('plan mode blocks execute tools too, so no shell command runs', async () => {
    const provider = new ScriptedProvider([
      toolCall('c1', 'run_command', { command: 'touch executed.txt' }),
      text('kế hoạch xong'),
    ])
    const approve = vi.fn(async () => true)
    const agent = new Agent(provider, {
      model: 'fake',
      workspaceRoot: workspace,
      mode: 'plan',
      approveToolCall: approve,
    })

    await agent.chat('run the tests')

    expect(existsSync(join(workspace, 'executed.txt'))).toBe(false)
    expect(approve).not.toHaveBeenCalled()
    expect(provider.requests[1].messages.find(message => message.role === 'tool')).toMatchObject({
      content: expect.stringContaining('denied'),
    })
  })

  it('the model cannot load the implement skill by itself to leave plan mode', async () => {
    const provider = new ScriptedProvider([
      toolCall('s1', 'load_skill', { name: 'implement' }),
      text('không tự chuyển'),
    ])
    const agent = new Agent(provider, {
      model: 'fake',
      workspaceRoot: workspace,
      mode: 'plan',
      skills: { registry: registry() },
      approveToolCall: async () => true,
    })

    await agent.chat('implement it')

    const toolMessage = provider.requests[1].messages.find(message => message.role === 'tool')
    expect(toolMessage).toMatchObject({ content: expect.stringContaining('disable-model-invocation') })
    expect(String(toolMessage?.content)).not.toContain('IMPLEMENT BODY')
  })

  it('setPolicyMode changes the policy and the system prompt for the next turn', async () => {
    const provider = new ScriptedProvider([
      toolCall('w1', 'write_file', { path: 'first.txt', content: 'a' }),
      text('blocked'),
      toolCall('w2', 'write_file', { path: 'second.txt', content: 'b' }),
      text('written'),
    ])
    const agent = new Agent(provider, {
      model: 'fake',
      workspaceRoot: workspace,
      mode: 'plan',
      limits: { maxIterations: 100 },
      approveToolCall: async () => true,
    })

    await agent.chat('try while planning')
    expect(existsSync(join(workspace, 'first.txt'))).toBe(false)

    agent.setPolicyMode('normal')
    await agent.chat('now implement')

    expect(existsSync(join(workspace, 'second.txt'))).toBe(true)
    expect(String(provider.requests[2].messages[0].content)).not.toMatch(/PLAN MODE/)
    expect(agent.getPolicyMode()).toBe('normal')
  })
})
