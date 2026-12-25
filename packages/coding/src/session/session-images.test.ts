import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentEvent } from '../agent/events.js'
import type { ModelRequest } from '../contracts/model.js'
import { jpeg, png } from '../images/images.test-support.js'
import type { ProviderEntry } from '../providers/factory.js'
import { JsonlSessionStore } from '../sessions/store.js'
import { lifecycleControlEvents } from '../test-utils/lifecycle.test-support.js'
import { Session } from './session.js'

const cleanups: (() => unknown)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
const live = () => new AbortController().signal
const entry: ProviderEntry = { id: 'p', type: 'chat-completions', endpoint: 'https://p.example/v1/chat/completions', model: 'm' }

function setup(over: Partial<ProviderEntry> = {}, root = mkdtempSync(join(tmpdir(), 'session-images-'))) {
  const requests: ModelRequest[] = []
  const events: AgentEvent[] = []
  const store = new JsonlSessionStore(join(root, '.sessions'))
  const session = new Session({ entries: [{ ...entry, ...over }], activeId: 'p', store, workspaceRoot: root, providerRetry: false, onEvent: event => events.push(event),
    createAdapter: () => ({ async *stream(request) {
      requests.push(structuredClone(request))
      const control = lifecycleControlEvents(request); if (control) { yield* control; return }
      yield { type: 'text-delta', text: 'done' }; yield { type: 'end' }
    } }) })
  cleanups.push(() => rmSync(root, { recursive: true, force: true }), () => session.close())
  const write = (name: string, bytes: string | Buffer = png(1440, 900)) => { mkdirSync(join(root, name, '..'), { recursive: true }); writeFileSync(join(root, name), bytes); return join(root, name) }
  return { root, session, requests, events, store, write }
}
const images = (request: ModelRequest) => request.messages.flatMap(m => m.role === 'user' ? m.images ?? [] : [])
const texts = (request: ModelRequest) => request.messages.map(m => m.content).join('\n')
const attached = (events: AgentEvent[]) => events.flatMap(e => e.type === 'image-attached' ? [[e.name, e.source]] : [])
const progress = (events: AgentEvent[]) => events.flatMap(e => e.type === 'progress' ? [e.message] : []).join('\n')

describe('images in a prompt', () => {
  it('sends an image named in the prompt with the very first request', async () => {
    const { session, requests, events, write } = setup()
    write('shots/a.png')
    await session.chat('Fix what is wrong in shots/a.png', live())
    expect(images(requests[0])).toMatchObject([{ name: 'shots/a.png', data: png(1440, 900).toString('base64') }])
    expect(events).toContainEqual({ type: 'image-attached', name: 'shots/a.png', width: 1440, height: 900, tokens: 1728, source: 'prompt' })
  })

  it('attaches four images and says which were left out', async () => {
    const { session, requests, events, write } = setup()
    for (const n of [1, 2, 3, 4, 5]) write(`${n}.png`, png(n, n))
    await session.chat('Compare 1.png 2.png 3.png 4.png 5.png', live())
    expect(images(requests[0]).map(x => x.name)).toEqual(['1.png', '2.png', '3.png', '4.png'])
    expect(progress(events)).toContain('5.png')
  })

  it('reports an unusable file and carries on', async () => {
    const { session, requests, events, write } = setup()
    write('a.png', '<html>')
    expect((await session.chat('Fix a.png', live())).content).toBe('done')
    expect(images(requests[0])).toEqual([])
    expect(progress(events)).toContain('a.png is not a PNG, JPEG or WebP image')
  })

  it('takes images from the caller first, and stops before any request when one is unusable', async () => {
    const { root, session, requests, events, write } = setup()
    write('a.png'); write('b.jpg', jpeg(10, 10)); write('bad.png', 'x')
    await session.chat('Compare with b.jpg', live(), undefined, { images: ['a.png'] })
    expect(attached(events)).toEqual([['a.png', 'flag'], ['b.jpg', 'prompt']])
    const before = requests.length
    await expect(session.chat('x', live(), undefined, { images: [join(root, 'bad.png')] })).rejects.toThrow(/bad\.png is not/)
    await expect(session.chat('x', live(), undefined, { images: ['a.png', 'a.png', 'a.png', 'a.png', 'a.png'] })).rejects.toThrow(/4 images/)
    expect(requests).toHaveLength(before)
    expect(session.isRunning()).toBe(false)
  })
})

describe('asking about an image without naming one', () => {
  it('lists recent images, or tells the model to ask', async () => {
    const { session, requests, write } = setup()
    await session.chat('đọc ảnh lỗi giúp mình', live())
    expect(texts(requests[0])).toContain('ask the user for its path')
    write('shots/loi.png')
    await session.chat('đọc ảnh lỗi giúp mình', live())
    expect(requests.at(-1)!.messages.map(m => m.content).filter(c => c.includes('shots/loi.png'))).toHaveLength(1)
    expect(images(requests.at(-1)!)).toEqual([])
  })

  it('stays silent when the model cannot view images', async () => {
    const { session, requests, write } = setup({ vision: false })
    write('a.png')
    await session.chat('look at the screenshot', live())
    expect(texts(requests[0])).not.toContain('Runtime note')
  })
})

it('scans workflow arguments, not the workflow text or injected skills', async () => {
  const { session, requests, events, write } = setup()
  write('template.png'); write('arg.png')
  await session.chat('Template mentions template.png. Arguments: arg.png', live(), 'arg.png')
  expect(attached(events)).toEqual([['arg.png', 'prompt']])
  expect(requests.length).toBeGreaterThan(0)
})

it('keeps bytes out of the journal and still has the image after a resume', async () => {
  const first = setup()
  const path = first.write('a.png')
  await first.session.chat('Describe a.png', live())
  const { id } = first.session
  const journal = readFileSync(join(first.store.directory, `${id}.jsonl`), 'utf8')
  expect(journal).toContain('a.png')
  expect(journal).not.toContain(png(1440, 900).toString('base64'))
  await first.session.close()
  rmSync(path)
  const second = setup({}, first.root)
  await second.session.resume(id)
  await second.session.chat('And the color?', live())
  expect(images(second.requests[0])).toMatchObject([{ name: 'a.png', data: png(1440, 900).toString('base64') }])
})

it('treats @file.png as an image and @name as an agent', () => {
  const { session, write } = setup()
  write('a.png')
  expect(session.dispatchAgent('@a.png mô tả')).toEqual({ kind: 'not_agent' })
  write('my shot.png')
  expect(session.dispatchAgent('@"my shot.png" mô tả')).toEqual({ kind: 'not_agent' })
  expect(session.dispatchAgent('@none.png mô tả')).toMatchObject({ kind: 'error' })
  const [agent] = session.agents()
  expect(session.dispatchAgent(`@${agent.name} check a.png`)).toMatchObject({ kind: 'agent', task: 'check a.png' })
})
