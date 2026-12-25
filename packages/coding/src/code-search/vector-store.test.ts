import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readVectors, searchVectors, writeVectors } from './vector-store.js'

const directories: string[] = []
afterEach(async () => { await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true }))) })
async function directory() { const path = await mkdtemp(join(tmpdir(), 'code-search-vectors-')); directories.push(path); return path }
const signal = () => new AbortController().signal

describe('LanceDB vector store', () => {
  it('does not create a missing database while reading or searching', async () => {
    const path = join(await directory(), 'missing')
    expect(await readVectors(path, signal())).toEqual([])
    expect(await searchVectors(path, [1, 0], 3, signal())).toEqual([])
    await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
  })
  it('persists and reloads vectors, searching by cosine similarity across vector magnitudes', async () => {
    const path = await directory()
    await writeVectors(path, [{ id: 'same', vector: [100, 0] }, { id: 'orthogonal', vector: [0, 1] }, { id: 'opposite', vector: [-1, 0] }], signal())
    expect((await readVectors(path, signal())).sort((a, b) => a.id.localeCompare(b.id))).toEqual([
      { id: 'opposite', vector: [-1, 0] }, { id: 'orthogonal', vector: [0, 1] }, { id: 'same', vector: [100, 0] },
    ])
    const results = await searchVectors(path, [1, 0], 3, signal())
    expect(results.map(row => row.id)).toEqual(['same', 'orthogonal', 'opposite'])
    expect(results.map(row => row.score)).toEqual([1, 0, -1])
    expect(await searchVectors(path, [1, 0], 0, signal())).toEqual([])
  })
  it('restricts candidate IDs before applying the result limit', async () => {
    const path = await directory()
    await writeVectors(path, [
      ...Array.from({ length: 40 }, (_, index) => ({ id: `excluded-${index}`, vector: [1, 0] })),
      { id: "allowed'quoted", vector: [0.5, 0.5] },
    ], signal())
    const results = await searchVectors(path, [1, 0], 1, signal(), ["allowed'quoted"])
    expect(results.map(row => row.id)).toEqual(["allowed'quoted"])
    expect(await searchVectors(path, [1, 0], 3, signal(), [])).toEqual([])
  })
  it('supports empty generations', async () => {
    const path = await directory()
    await writeVectors(path, [], signal())
    expect(await readVectors(path, signal())).toEqual([])
    expect(await searchVectors(path, [1, 0], 2, signal())).toEqual([])
  })
  it.each([
    [{ id: 'a', vector: [0, 0] }], [{ id: 'a', vector: [] }], [{ id: 'a', vector: [NaN] }],
    [{ id: 'a', vector: [Infinity] }], [{ id: 'a', vector: [1] }, { id: 'b', vector: [1, 0] }],
    [{ id: 'a', vector: [1] }, { id: 'a', vector: [2] }],
  ].map(rows => ({ rows })))('rejects invalid stored vectors: %j', async ({ rows }) => {
    await expect(writeVectors(await directory(), rows, signal())).rejects.toThrow()
  })
  it('rejects invalid query vectors, incompatible dimensions, and canceled operations', async () => {
    const path = await directory()
    await writeVectors(path, [{ id: 'a', vector: [1, 0] }], signal())
    for (const vector of [[0, 0], [NaN, 0], [1, 0, 0]]) await expect(searchVectors(path, vector, 1, signal())).rejects.toThrow()
    const controller = new AbortController(); controller.abort()
    await expect(writeVectors(path, [{ id: 'a', vector: [1, 0] }], controller.signal)).rejects.toThrow()
    await expect(readVectors(path, controller.signal)).rejects.toThrow()
    await expect(searchVectors(path, [1, 0], 1, controller.signal)).rejects.toThrow()
  })
})
