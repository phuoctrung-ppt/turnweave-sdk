import { join, resolve } from 'node:path'
import { stat } from 'node:fs/promises'
import type { Table } from '@lancedb/lancedb'

type VectorRow = { id: string; vector: number[] }

function validateVector(vector: number[], dimensions?: number): void {
  if (!Array.isArray(vector) || !vector.length || (dimensions !== undefined && vector.length !== dimensions)
    || vector.some(value => typeof value !== 'number' || !Number.isFinite(value) || !Number.isFinite(Math.fround(value)))
    || !vector.some(value => Math.fround(value) !== 0)) throw new Error('Invalid or incompatible vector dimensions/values')
}

function validateRows(rows: VectorRow[]): void {
  const ids = new Set<string>()
  let dimensions: number | undefined
  for (const row of rows) {
    if (typeof row.id !== 'string' || !row.id || ids.has(row.id)) throw new Error('Invalid or duplicate vector ID')
    ids.add(row.id)
    validateVector(row.vector, dimensions)
    dimensions = row.vector.length
  }
}

async function tableExists(directory: string): Promise<boolean> {
  try { return (await stat(join(directory, 'symbols.lance'))).isDirectory() }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

/** Writes one fresh generation; native LanceDB is loaded only on vector operations. */
export async function writeVectors(directory: string, rows: VectorRow[], signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  validateRows(rows)
  const { connect } = await import('@lancedb/lancedb')
  signal.throwIfAborted()
  const connection = await connect(resolve(directory))
  let table: Table | undefined
  try {
    signal.throwIfAborted()
    if (rows.length) table = await connection.createTable('symbols', rows)
    signal.throwIfAborted()
  } finally { table?.close(); connection.close() }
}

export async function readVectors(directory: string, signal: AbortSignal): Promise<VectorRow[]> {
  signal.throwIfAborted()
  if (!(await tableExists(directory))) { signal.throwIfAborted(); return [] }
  const { connect } = await import('@lancedb/lancedb')
  signal.throwIfAborted()
  const connection = await connect(resolve(directory))
  let table: Table | undefined
  try {
    if (!(await connection.tableNames()).includes('symbols')) { signal.throwIfAborted(); return [] }
    signal.throwIfAborted()
    table = await connection.openTable('symbols')
    const values = await table.query().select(['id', 'vector']).toArray()
    signal.throwIfAborted()
    const rows: VectorRow[] = values.map(row => ({ id: row.id, vector: Array.from(row.vector as Iterable<number>) }))
    validateRows(rows)
    return rows
  } finally { table?.close(); connection.close() }
}

export async function searchVectors(directory: string, queryVector: number[], limit: number, signal: AbortSignal,
  allowedIds?: string[]): Promise<{ id: string; score: number }[]> {
  signal.throwIfAborted()
  validateVector(queryVector)
  if (!Number.isInteger(limit) || limit < 0) throw new Error('Invalid vector search limit')
  if (!limit || allowedIds?.length === 0) return []
  if (!(await tableExists(directory))) { signal.throwIfAborted(); return [] }
  const { connect } = await import('@lancedb/lancedb')
  signal.throwIfAborted()
  const connection = await connect(resolve(directory))
  let table: Table | undefined
  try {
    if (!(await connection.tableNames()).includes('symbols')) { signal.throwIfAborted(); return [] }
    signal.throwIfAborted()
    table = await connection.openTable('symbols')
    const sample = await table.query().select(['vector']).limit(1).toArray()
    signal.throwIfAborted()
    if (!sample.length) return []
    validateVector(queryVector, Array.from(sample[0].vector as Iterable<number>).length)
    let query = table.vectorSearch(queryVector).distanceType('cosine')
    if (allowedIds) {
      const literals = [...new Set(allowedIds)].map(id => `'${id.replace(/'/g, "''")}'`)
      query = query.where(`id IN (${literals.join(',')})`)
    }
    const values = await query.select(['id', '_distance']).limit(limit).toArray()
    signal.throwIfAborted()
    return values.map(row => {
      if (typeof row.id !== 'string' || typeof row._distance !== 'number' || !Number.isFinite(row._distance)) {
        throw new Error('Invalid vector search result')
      }
      return { id: row.id, score: Math.max(-1, Math.min(1, 1 - row._distance)) }
    })
  } finally { table?.close(); connection.close() }
}
