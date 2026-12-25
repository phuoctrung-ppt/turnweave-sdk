import { expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JsonlSessionStore } from './store.js'

const barrier = vi.hoisted(() => ({ wait: undefined as Promise<void> | undefined, entered: undefined as (() => void) | undefined }))
vi.mock('fs/promises', async original => {
  const actual = await original<typeof import('node:fs/promises')>()
  return { ...actual, mkdir: async (...args: Parameters<typeof actual.mkdir>) => {
    const wait = barrier.wait
    if (wait) { barrier.wait = undefined; barrier.entered?.(); await wait }
    return actual.mkdir(...args)
  } }
})

it('retains append invocation order when concurrent checkpoint IO completes in another order', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'checkpoint-order-'))
  let release!: () => void
  let entered!: () => void
  const started = new Promise<void>(resolve => { entered = resolve })
  barrier.wait = new Promise<void>(resolve => { release = resolve }); barrier.entered = entered
  try {
    const store = new JsonlSessionStore(dir)
    const first = store.append('task', { type: 'loop-checkpoint', messages: [{ role: 'user', content: 'earlier state' }] })
    await started
    const second = store.append('task', { type: 'loop-checkpoint', messages: [{ role: 'user', content: 'latest state' }] })
    await Promise.race([second, new Promise(resolve => setTimeout(resolve, 20))])
    release(); await Promise.all([first, second])
    expect((await store.load('task')).messages).toEqual([{ role: 'user', content: 'latest state' }])
    expect((await readFile(join(dir, 'task.jsonl'), 'utf8')).split('\n').filter(Boolean)).toHaveLength(2)
  } finally { release(); barrier.wait = undefined; barrier.entered = undefined; await rm(dir, { recursive: true, force: true }) }
})
