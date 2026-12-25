import { expect, it } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JsonlSessionStore, Session, type AgentEvent, type ModelEvent, type ModelRequest, type ProviderAdapter } from '@turnweave/coding'
import { lifecycleControlEvents } from '@turnweave/coding/test-utils/lifecycle.test-support.js'

class Provider implements ProviderAdapter {
  async *stream(request: ModelRequest): AsyncIterable<ModelEvent> {
    yield* lifecycleControlEvents(request) ?? [{ type: 'text-delta', text: 'hello from the SDK' }, { type: 'end' }]
  }
}

it('runs a turn through the public SDK entry without the CLI or TUI', async () => {
  const events: AgentEvent[] = []
  const session = new Session({
    store: new JsonlSessionStore(mkdtempSync(join(tmpdir(), 'sdk-consumer-'))),
    entries: [{ id: 'fake', type: 'ollama', endpoint: 'http://local', model: 'm' }],
    activeId: 'fake',
    provider: new Provider(),
    onEvent: event => events.push(event),
  })
  const result = await session.chat('hi', new AbortController().signal)
  expect(result.content).toBe('hello from the SDK')
  expect(events.some(event => event.type === 'text-delta')).toBe(true)
})
