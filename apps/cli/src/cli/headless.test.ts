import { lifecycleControlEvents } from '@turnweave/coding/test-utils/lifecycle.test-support.js'
import { describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { ModelEvent, ModelRequest, ProviderAdapter } from '@turnweave/coding/contracts/model.js'
import type { AgentEvent } from '@turnweave/coding/agent/events.js'
import { JsonlSessionStore } from '@turnweave/coding/sessions/store.js'
import { createSkillRegistry } from '@turnweave/coding/skills/registry.js'
import { bundledSkillsDir } from '@turnweave/coding/skills/defaults.js'
import { png } from '@turnweave/coding/images/images.test-support.js'
import { runHeadless } from './headless.js'
import { BudgetExceededError } from '@turnweave/coding/providers/budget.js'
import { Session } from '@turnweave/coding/session/session.js'

class Scripted implements ProviderAdapter {
  private calls = 0
  constructor(private readonly turns: ModelEvent[][]) {}
  async *stream(_request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelEvent> {
    const control = lifecycleControlEvents(_request); if (control) { yield* control; return }

    signal.throwIfAborted()
    for (const event of this.turns[this.calls++] ?? [{ type: 'end' as const }]) yield event
  }
}

function sessionWith(provider: ProviderAdapter) {
  return (onEvent: (event: AgentEvent) => void) => new Session({
    store: new JsonlSessionStore(mkdtempSync(join(tmpdir(), 'headless-'))),
    entries: [{ id: 'ollama', type: 'ollama', endpoint: 'http://local', model: 'm' }],
    activeId: 'ollama',
    provider,
    onEvent,
  })
}

function parse(lines: string[]) {
  return lines.map(line => JSON.parse(line) as { type: string; [key: string]: unknown })
}

describe('runHeadless', () => {
  it('in text và usage dạng JSON lines rồi trả exit 0', async () => {
    const lines: string[] = []
    const provider = new Scripted([[
      { type: 'text-delta', text: 'xin chào' },
      { type: 'usage', usage: { inputTokens: 3, outputTokens: 2 } },
      { type: 'end' },
    ]])
    const code = await runHeadless('hi', {
      write: line => lines.push(line),
      createSession: sessionWith(provider),
    })

    expect(code).toBe(0)
    const events = parse(lines)
    expect(events.find(e => e.type === 'text-delta')).toEqual({ type: 'text-delta', text: 'xin chào' })
    expect(events.at(-1)).toMatchObject({ type: 'done', exitCode: 0 })
  })

  it('tự từ chối tool cần approval vì không có người duyệt, không ghi file', async () => {
    const relative = 'headless-approval-probe.txt'
    const target = join(process.cwd(), relative)
    const provider = new Scripted([
      [{ type: 'tool-call-delta', id: 'c1', name: 'write_file', argumentsDelta: JSON.stringify({ path: relative, content: 'x' }) }, { type: 'end' }],
      [{ type: 'text-delta', text: 'đã dừng' }, { type: 'end' }],
    ])
    const lines: string[] = []
    const code = await runHeadless('ghi', { write: line => lines.push(line), createSession: sessionWith(provider) })

    expect(code).toBe(0)
    expect(existsSync(target)).toBe(false)
    const results = parse(lines).filter(e => e.type === 'tool-result')
    expect(JSON.stringify(results)).toContain('approval_denied')
  })

  it('lỗi provider trả exit 1 và có sự kiện error có cấu trúc', async () => {
    const lines: string[] = []
    const failing: ProviderAdapter = { async *stream(loopRequest: Parameters<typeof lifecycleControlEvents>[0]) {
    const control = lifecycleControlEvents(loopRequest); if (control) { yield* control; return }
 throw new Error('boom') } }
    const code = await runHeadless('x', { write: line => lines.push(line), createSession: sessionWith(failing) })

    expect(code).toBe(1)
    expect(parse(lines).at(-1)).toMatchObject({ type: 'done', exitCode: 1 })
    expect(parse(lines).some(e => e.type === 'error')).toBe(true)
  })

  it('/plan chạy workflow chỉ đọc và ghi rõ skill/mode trong JSON lines', async () => {
    const base = mkdtempSync(join(tmpdir(), 'headless-plan-'))
    const skills = createSkillRegistry({ roots: [{ scope: 'bundled', path: bundledSkillsDir() }] })
    const provider = new Scripted([
      [
        { type: 'tool-call-delta', id: 'w1', name: 'write_file', argumentsDelta: JSON.stringify({ path: 'blocked.txt', content: 'x' }) },
        { type: 'end' },
      ],
      [{ type: 'text-delta', text: 'kế hoạch' }, { type: 'end' }],
    ])
    const lines: string[] = []

    try {
      const code = await runHeadless('/plan add cache', {
        write: line => lines.push(line),
        createSession: onEvent => new Session({
          store: new JsonlSessionStore(join(base, 'sessions')),
          entries: [{ id: 'ollama', type: 'ollama', endpoint: 'http://local', model: 'm' }],
          activeId: 'ollama',
          provider,
          model: 'm',
          workspaceRoot: base,
          skills,
          onEvent,
        }),
      })

      expect(code).toBe(0)
      const events = parse(lines)
      expect(events.find(event => event.type === 'workflow-start')).toMatchObject({
        workflow: 'plan',
        mode: 'plan',
        skill: { name: 'plan', qualifiedName: 'plan', scope: 'bundled' },
      })
      expect(events.some(event => event.type === 'tool-result' && JSON.stringify(event).includes('denied'))).toBe(true)
      expect(existsSync(join(base, 'blocked.txt'))).toBe(false)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
})

it('reports budget stop reason in JSON lines and returns failure',async()=>{
  const lines:string[]=[]
  const budget:ProviderAdapter={async *stream(loopRequest: Parameters<typeof lifecycleControlEvents>[0]){
    const control = lifecycleControlEvents(loopRequest); if (control) { yield* control; return }
throw new BudgetExceededError('requests')}}
  const code=await runHeadless('run',{write:line=>lines.push(line),createSession:sessionWith(budget)})
  expect(code).toBe(1)
  expect(parse(lines).find(event=>event.type==='loop-stopped')).toMatchObject({reason:'budget_exceeded',iteration:2,toolCallCount:0})
  expect(parse(lines).at(-1)).toMatchObject({type:'done',exitCode:1})
})

describe('images given on the command line', () => {
  async function run(prompt: string, images: string[]) {
    const root = mkdtempSync(join(tmpdir(), 'headless-images-'))
    writeFileSync(join(root, 'a.png'), png(1440, 900))
    writeFileSync(join(root, 'bad.png'), '<html>')
    const requests: ModelRequest[] = []
    const lines: string[] = []
    try {
      const code = await runHeadless(prompt, { images: images.map(name => join(root, name)), write: line => lines.push(line), createSession: onEvent => new Session({
        store: new JsonlSessionStore(join(root, 'sessions')), entries: [{ id: 'p', type: 'chat-completions', endpoint: 'http://local', model: 'm' }], activeId: 'p', workspaceRoot: root, onEvent,
        provider: { async *stream(request) {
          requests.push(request)
          const control = lifecycleControlEvents(request); if (control) { yield* control; return }
          yield { type: 'text-delta', text: 'ok' }; yield { type: 'end' }
        } },
      }) })
      return { code, requests, events: parse(lines), output: lines.join('\n') }
    } finally { rmSync(root, { recursive: true, force: true }) }
  }

  it.each(['Review the page', '/plan rebuild this page'])('sends them with "%s" and reports them without their bytes', async prompt => {
    const { code, requests, events, output } = await run(prompt, ['a.png'])
    expect(code).toBe(0)
    expect(requests[0].messages.flatMap(m => m.role === 'user' ? m.images ?? [] : [])).toMatchObject([{ name: 'a.png', data: png(1440, 900).toString('base64') }])
    expect(events).toContainEqual({ type: 'image-attached', name: 'a.png', width: 1440, height: 900, tokens: 1728, source: 'flag' })
    expect(output).not.toContain(png(1440, 900).toString('base64'))
  })

  it.each([
    ['Review the page', 'bad.png', /bad\.png is not a PNG/], ['Review the page', 'none.png', /Cannot open image none\.png/], ['@explorer review the page', 'a.png', /subagent/i],
  ])('stops "%s" with %s before any request', async (prompt, image, message) => {
    const { code, requests, events } = await run(prompt, [image])
    expect(code).toBe(1)
    expect(requests).toEqual([])
    expect(events.find(event => event.type === 'error')?.message).toMatch(message)
  })
})
