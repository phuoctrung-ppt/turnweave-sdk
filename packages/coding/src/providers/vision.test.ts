import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ProviderError, type ImageRef, type ModelEvent, type ModelRequest, type ProviderAdapter } from '../contracts/model.js'
import { ImageStore } from '../images/store.js'
import { png } from '../images/images.test-support.js'
import type { ProviderEntry } from './factory.js'
import { ReasoningControl } from './reasoning.js'
import { VisionControl } from './vision.js'

const entry: ProviderEntry = { id: 'p', type: 'chat-completions', endpoint: 'https://p.example/v1/chat/completions', model: 'm' }
const live = () => new AbortController().signal
const refusal = (status: number, detail = '') => new ProviderError('unknown', `HTTP ${status}${detail}`, false, { status })
const UNSUPPORTED = ': this model does not support image input'
const REFUSED = 'The server refused the latest image. Continuing without it.'
const CANNOT = "This model can't view images. Continuing with text only."

type Reply = (request: ModelRequest) => Error | undefined
function setup(reply: Reply = () => undefined) {
  const store = new ImageStore(mkdtempSync(join(tmpdir(), 'vision-')))
  const notices: string[] = []
  const requests: ModelRequest[] = []
  const adapter: ProviderAdapter = {
    async *stream(request): AsyncIterable<ModelEvent> {
      requests.push(request)
      const error = reply(request)
      if (error) throw error
      yield { type: 'text-delta', text: 'ok' }
      yield { type: 'end' }
    },
  }
  const control = new VisionControl({ store, notify: message => notices.push(message) })
  const send = async (request: ModelRequest, at = entry, signal = live()) => {
    const events: ModelEvent[] = []
    for await (const event of control.wrap(at, adapter).stream(request, signal)) events.push(event)
    return events
  }
  return { store, notices, requests, adapter, control, send }
}
const ask = (...images: ImageRef[]): ModelRequest => ({ model: 'm', tools: [], messages: images.length
  ? images.map(image => ({ role: 'user' as const, content: 'look', images: [image] })) : [{ role: 'user', content: 'hi' }] })
const names = (request: ModelRequest) => request.messages.flatMap(m => m.role === 'user' ? m.images ?? [] : []).map(image => image.name)

describe('VisionControl', () => {
  it('loads the bytes into a copy and leaves the conversation alone', async () => {
    const { store, requests, send } = setup()
    const ref = store.put(png(10, 10), 'a.png')
    const request = ask(ref)
    await send(request)
    expect(requests[0].messages[0]).toMatchObject({ content: 'look', images: [{ name: 'a.png', data: png(10, 10).toString('base64') }] })
    expect(JSON.stringify(request)).not.toContain('"data"')
  })

  it('passes a request without images through untouched', async () => {
    const { requests, send } = setup()
    const request = ask()
    await send(request)
    expect(requests[0]).toBe(request)
  })

  it('says when a stored image is gone', async () => {
    const { store, requests, send } = setup()
    const ref = store.put(png(10, 10), 'a.png')
    rmSync(store.dir, { recursive: true })
    await send(ask(ref))
    expect(names(requests[0])).toEqual([])
    expect(requests[0].messages[0].content).toContain('[image a.png is no longer available]')
  })

  it.each([{ ...entry, type: 'anthropic' as const }, { ...entry, vision: false }])('sends text only where images are not supported (%o)', async at => {
    const { store, requests, notices, control, send } = setup()
    const ref = store.put(png(10, 10), 'a.png')
    expect(control.canView(at, 'm')).toBe(false)
    await send(ask(ref), at)
    await send(ask(ref), at)
    expect(requests.map(names)).toEqual([[], []])
    expect(requests[0].messages[0].content).toContain('a.png')
    expect(notices).toEqual([CANNOT])
  })

  it.each([400, 404, 415, 422])('repeats once without images after HTTP %i and remembers a model that cannot view any', async status => {
    const { store, requests, notices, control, send } = setup(request => names(request).length ? refusal(status, UNSUPPORTED) : undefined)
    const ref = store.put(png(10, 10), 'a.png')
    expect(control.canView(entry, 'm')).toBe(true)
    expect((await send(ask(ref))).at(-1)).toEqual({ type: 'end' })
    await send(ask(ref))
    expect(requests.map(names)).toEqual([['a.png'], [], []])
    expect(notices).toEqual([CANNOT])
    expect(control.canView(entry, 'm')).toBe(false)
    expect(control.canView(entry, 'other')).toBe(true)
  })

  it('keeps viewing images after the server refused one bad image', async () => {
    const { store, requests, notices, control, send } = setup(request => names(request).includes('bad.png') ? refusal(400) : undefined)
    const bad = store.put(png(11, 11), 'bad.png')
    await send(ask(bad))
    await send(ask(bad, store.put(png(10, 10), 'good.png')))
    expect(requests.map(names)).toEqual([['bad.png'], [], ['good.png']])
    expect(notices).toEqual([REFUSED])
    expect(control.canView(entry, 'm')).toBe(true)
  })

  it.each([
    ['No endpoints found that support image input', false],
    ['Invalid content type. image_url is only supported by certain models.', false],
    ['unknown variant `image_url`, expected `text`', false],
    ['At most 0 image(s) may be provided in one request.', false],
    ['The image data you provided does not represent a valid image', true],
    ['This endpoint does not support images larger than 4096 pixels', true],
    ['You uploaded an unsupported image. Use png, jpeg, gif or webp', true],
  ])('reads from the first refusal whether the model views images: %s', async (message, views) => {
    const { store, control, send } = setup(request => names(request).length ? refusal(400, `: ${message}`) : undefined)
    await send(ask(store.put(png(10, 10), 'a.png')))
    expect(control.canView(entry, 'm')).toBe(views)
  })

  it('stops sending images after it refused two different ones without a reason', async () => {
    const { store, requests, notices, control, send } = setup(request => names(request).length ? refusal(400) : undefined)
    const [a, b] = [store.put(png(10, 10), 'a.png'), store.put(png(11, 11), 'b.png')]
    await send(ask(a))
    await send(ask(a, b))
    await send(ask(a, b))
    expect(requests.map(names)).toEqual([['a.png'], [], ['b.png'], [], []])
    expect(notices).toEqual([REFUSED, CANNOT])
    expect(control.canView(entry, 'm')).toBe(false)
  })

  it.each([[413, ''], [400, ': maximum context length is 8192 tokens']])('does not take a request that is too large (HTTP %i%s) for a model without vision', async (status, detail) => {
    const { store, control, send } = setup(request => names(request).length ? refusal(status, detail) : undefined)
    for (const size of [10, 11, 12]) await send(ask(store.put(png(size, size), `${size}.png`)))
    expect(control.canView(entry, 'm')).toBe(true)
  })

  it('counts an image that another request got accepted while this one was being refused', async () => {
    const { store, control } = setup()
    const [first, bad, good] = [12, 11, 10].map(size => store.put(png(size, size), `${size}.png`))
    const run = async (adapter: ProviderAdapter, image: ImageRef) => { for await (const _ of control.wrap(entry, adapter).stream(ask(image), live())); }
    const refuse = (during?: () => Promise<void>): ProviderAdapter => ({ async *stream(request) {
      if (names(request).length) { await during?.(); throw refusal(400) }
      yield { type: 'end' }
    } })
    await run(refuse(), first)
    await run(refuse(() => run({ async *stream() { yield { type: 'end' } } }, good)), bad)
    expect(control.canView(entry, 'm')).toBe(true)
  })

  it('drops images the server took before when the request grew too large', async () => {
    let limit = 2
    const { store, requests, notices, send } = setup(request => names(request).length > limit ? refusal(413) : undefined)
    const images = [10, 11, 12].map(size => store.put(png(size, size), `${size}.png`))
    await send(ask(...images.slice(0, 2)))
    limit = 0
    await send(ask(...images))
    await send(ask(...images))
    expect(requests.map(request => names(request).length)).toEqual([2, 3, 2, 0, 0])
    expect(notices).toEqual([REFUSED])
  })

  it('reports the original error and learns nothing when the request fails without images too', async () => {
    const first = refusal(400)
    const { store, notices, requests, control, send } = setup(request => names(request).length ? first : refusal(422))
    await expect(send(ask(store.put(png(10, 10), 'a.png')))).rejects.toBe(first)
    expect(requests).toHaveLength(2)
    expect(notices).toEqual([])
    expect(control.canView(entry, 'm')).toBe(true)
  })

  it.each([500, 429, 401])('does not repeat after HTTP %i', async status => {
    const { store, requests, send } = setup(() => refusal(status))
    await expect(send(ask(store.put(png(10, 10), 'a.png')))).rejects.toThrow(`HTTP ${status}`)
    expect(requests).toHaveLength(1)
  })

  it.each([entry, { ...entry, vision: true }])('drops only the new image once the model is known to view images (%o)', async at => {
    const { store, requests, notices, control, send } = setup(request => names(request).includes('bad.png') ? refusal(400) : undefined)
    const good = store.put(png(10, 10), 'good.png')
    const bad = store.put(png(11, 11), 'bad.png')
    if (!at.vision) await send(ask(good), at)
    await send(ask(good, bad), at)
    await send(ask(good, bad), at)
    const sent = requests.slice(at.vision ? 0 : 1).map(names)
    expect(sent[0]).toEqual(['good.png', 'bad.png'])
    expect(sent.at(-1)).toEqual(at.vision ? [] : ['good.png'])
    expect(sent).toHaveLength(3)
    expect(notices).toEqual(['The server refused the latest image. Continuing without it.'])
    expect(control.canView(at, 'm')).toBe(true)
  })

  it('does not blame images the server accepted before, for example when the conversation is too long', async () => {
    let full = false
    const { store, requests, notices, send } = setup(() => full ? refusal(400) : undefined)
    const ref = store.put(png(10, 10), 'a.png')
    await send(ask(ref))
    full = true
    await expect(send(ask(ref))).rejects.toThrow('HTTP 400')
    expect(requests).toHaveLength(2)
    expect(notices).toEqual([])
  })

  it('does not repeat after a cancel or once text was delivered', async () => {
    const abort = new AbortController()
    const cancelled = setup(() => { abort.abort(); return refusal(400) })
    await expect(cancelled.send(ask(cancelled.store.put(png(10, 10), 'a.png')), entry, abort.signal)).rejects.toThrow()
    expect(cancelled.requests).toHaveLength(1)

    const { store } = setup()
    let calls = 0
    const control = new VisionControl({ store, notify: () => {} })
    const late: ProviderAdapter = { async *stream() { calls++; yield { type: 'text-delta', text: 'a' }; throw refusal(400) } }
    await expect((async () => { for await (const _ of control.wrap(entry, late).stream(ask(store.put(png(10, 10), 'a.png')), live())); })()).rejects.toThrow()
    expect(calls).toBe(1)
  })

  it('keeps the reasoning level when the server refuses only the images', async () => {
    const { store, notices, requests, adapter, control } = setup(request => names(request).length ? refusal(400, UNSUPPORTED) : undefined)
    const reasoning = new ReasoningControl({ level: 'medium', notify: message => notices.push(message) })
    for await (const _ of control.wrap(entry, reasoning.wrap(entry, adapter)).stream(ask(store.put(png(10, 10), 'a.png')), live()));
    expect(requests.map(request => [names(request).length, request.reasoningEffort])).toEqual([[1, 'medium'], [1, undefined], [0, 'medium']])
    expect(reasoning.status(entry, 'm')).toEqual({ level: 'medium', sent: 'medium' })
    expect(notices).toEqual([CANNOT])
  })
})
