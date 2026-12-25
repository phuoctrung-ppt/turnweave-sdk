import { afterEach, expect, it } from 'vitest'
import { Agent } from './core.js'
import { lifecycleControlEvents } from '../test-utils/lifecycle.test-support.js'
import { settings } from '../config/settings.js'
import type { ModelEvent, ModelRequest } from '../contracts/model.js'

afterEach(() => { settings.context.promptCache = 'off' })

it('attaches stable-prefix cache hints only when user settings opt in and sorts tool schemas', async () => {
  settings.context.promptCache = 'anthropic'
  const requests: ModelRequest[] = []
  const agent = new Agent({
    async *stream(request) {
      requests.push(structuredClone(request))
      const control = lifecycleControlEvents(request)
      if (control) { yield* control; return }
      const events: ModelEvent[] = [{ type: 'text-delta', text: 'answer' }, { type: 'end' }]
      yield* events
    },
  }, { model: 'test-model' })

  await agent.chat('do the task')

  expect(requests[0].cacheHints).toEqual({ policy: 'stable-prefix-v1', messageIndices: [0] })
  expect(requests[0].tools.map(tool => tool.name)).toEqual(
    [...requests[0].tools.map(tool => tool.name)].sort(),
  )
})
