import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { ModelRequest } from '../contracts/model.js'
import { ImageStore } from '../images/store.js'
import { lifecycleControlEvents } from '../test-utils/lifecycle.test-support.js'
import { Agent } from './core.js'

it.each([[true, true], [false, false], [undefined, true]])('offers view_image only when the model can view images (%s)', async (canView, offered) => {
  const root = mkdtempSync(join(tmpdir(), 'offer-'))
  const requests: ModelRequest[] = []
  const agent = new Agent({ async *stream(request) { requests.push(structuredClone(request)); const control = lifecycleControlEvents(request); if (control) { yield* control; return } yield { type: 'text-delta', text: 'x' }; yield { type: 'end' } } },
    { model: 'm', workspaceRoot: root, limits: { maxIterations: 4 }, imageStore: new ImageStore(join(root, 'images')), ...(canView !== undefined && { canViewImages: () => canView }) })
  await agent.chat('Review the page in index.html')
  const tools = new Set(requests.flatMap(request => request.tools.map(tool => tool.name)))
  expect(tools.has('read_file')).toBe(true)
  expect(tools.has('view_image')).toBe(offered)
  expect(JSON.stringify(requests[0].messages).includes('view_image')).toBe(offered)
})
