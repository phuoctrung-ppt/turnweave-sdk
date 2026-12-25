import { expect, it } from 'vitest'
import { mkdtemp, readFile, rm, writeFile, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Checkpoints, sha256 } from '../src/index.ts'

it('restores shell edits across restarts only after confirmation and rejects traversal', async ({ onTestFinished }) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'turnweave-')))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'history')
  const full = join(root, 'a')
  const after = Buffer.from('after')
  await writeFile(full, after)
  const history = await Checkpoints.open(root, file)
  const record = history.start('edit')
  await record.ran()
  await record.wrote({ path: 'a', full, after: sha256(after), before: Buffer.from('old'), source: 'shell' })
  const reopened = await Checkpoints.open(root, file)
  const [{ id }] = reopened.list()
  await expect(reopened.undo(id)).rejects.toThrow(/confirm/)
  const data = JSON.parse(await readFile(file, 'utf8'))
  await expect(reopened.undo(id, ['a'])).resolves.toEqual({ paths: ['a'], commands: 1 })
  expect(await readFile(full, 'utf8')).toBe('old')
  expect((await Checkpoints.open(root, file)).list()).toEqual([])
  data.entries[0].changes[0].path = '../outside'
  await writeFile(file, JSON.stringify(data))
  await expect(Checkpoints.open(root, file)).rejects.toThrow(/Invalid/)
})

it('serializes concurrent checkpoint writers and refuses stale undo before touching files', async ({
  onTestFinished,
}) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tw-shared-')))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'history')
  const open = () => Checkpoints.open(root, file)
  const [a, b] = await Promise.all([open(), open()])
  const change = async (path: string) => {
    const full = join(root, path)
    const bytes = Buffer.from(path)
    await writeFile(full, bytes)
    return { path, full, after: sha256(bytes) }
  }
  const first = a.start('first')
  const second = b.start('second')
  await Promise.all([first.wrote(await change('a')), second.wrote(await change('b'))])
  await a.refresh()
  const entries = a.list()
  expect(entries).toHaveLength(2)
  const id = entries[1].id
  expect(a.preview(id)).toHaveLength(2)
  await second.wrote(await change('c'))
  await expect(a.undo(id)).rejects.toThrow(/history changed/)
  for (const path of ['a', 'b', 'c']) expect(await readFile(join(root, path), 'utf8')).toEqual(path)
  await a.refresh()
  expect(a.preview(id)).toHaveLength(3)
  await a.undo(id)
  await first.wrote(await change('d'))
  expect((await open()).list().flatMap((e) => e.changes.map((c) => c.path))).toEqual(['d'])
})
