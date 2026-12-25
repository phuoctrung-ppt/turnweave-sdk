import { lifecycleControlEvents } from '@turnweave/coding/test-utils/lifecycle.test-support.js'
import { describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { AgentEvent, ModelEvent, ModelRequest, ProviderAdapter } from '@turnweave/coding/agent/contracts.js'
import { JsonlSessionStore } from '@turnweave/coding/sessions/store.js'
import { createSkillRegistry } from '@turnweave/coding/skills/registry.js'
import { bundledSkillsDir } from '@turnweave/coding/skills/defaults.js'
import { runHeadless } from '../../apps/cli/src/cli/headless.js'
import { Session } from '@turnweave/coding/session/session.js'
import { ProcessManager } from '@turnweave/coding/tools/process-manager.js'

class Scripted implements ProviderAdapter {
  private calls = 0
  constructor(private readonly turns: ModelEvent[][]) {}
  async *stream(_request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelEvent> {
    const control = lifecycleControlEvents(_request); if (control) { yield* control; return }

    signal.throwIfAborted()
    for (const event of this.turns[this.calls++] ?? [{ type: 'end' as const }]) yield event
  }
}

function parse(lines: string[]) {
  return lines.map(line => JSON.parse(line) as { type: string; [key: string]: unknown })
}

describe('e2e smoke', () => {
  it('plan workflow stays read-only on a fixture repo', async () => {
    const base = mkdtempSync(join(tmpdir(), 'e2e-plan-'))
    const skills = createSkillRegistry({ roots: [{ scope: 'bundled', path: bundledSkillsDir() }] })
    const provider = new Scripted([
      [{ type: 'tool-call-delta', id: 'w1', name: 'write_file', argumentsDelta: JSON.stringify({ path: 'blocked.txt', content: 'x' }) }, { type: 'end' }],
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
      expect(existsSync(join(base, 'blocked.txt'))).toBe(false)
      expect(parse(lines).some(e => e.type === 'tool-result' && JSON.stringify(e).includes('denied'))).toBe(true)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('cancelling a running process leaves no active process', async () => {
    const manager = new ProcessManager()
    const controller = new AbortController()
    const promise = manager.run({
      command: 'sleep 30',
      cwd: process.cwd(),
      timeoutMs: 60000,
      signal: controller.signal,
    })
    controller.abort()
    const result = await promise
    expect(result.status).toBe('cancelled')
    expect(manager.activeCount).toBe(0)
  })
})
