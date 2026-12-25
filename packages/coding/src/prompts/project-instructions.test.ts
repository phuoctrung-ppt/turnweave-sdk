import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { instructionsForPath, loadProjectInstructions } from './project-instructions.js'

describe('project instructions', () => {
  let root: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'instructions-'))
    await mkdir(join(root, 'src', 'deep'), { recursive: true })
    await mkdir(join(root, 'docs'), { recursive: true })
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('collects instructions from workspace root down to the target directory', async () => {
    await writeFile(join(root, 'AGENTS.md'), 'root rules')
    await writeFile(join(root, 'src', 'AGENTS.md'), 'src rules')

    const found = await loadProjectInstructions(root, join(root, 'src', 'deep'))

    expect(found.map(i => i.content)).toEqual(['root rules', 'src rules'])
  })

  it('applies a subdirectory instruction only inside its scope', async () => {
    await writeFile(join(root, 'AGENTS.md'), 'root rules')
    await writeFile(join(root, 'src', 'AGENTS.md'), 'src rules')
    const found = await loadProjectInstructions(root, join(root, 'src'))

    const forDocs = instructionsForPath(found, join(root, 'docs', 'a.md'))
    const forSrc = instructionsForPath(found, join(root, 'src', 'x.ts'))

    expect(forDocs.map(i => i.content)).toEqual(['root rules'])
    expect(forSrc.map(i => i.content)).toEqual(['root rules', 'src rules'])
  })

  it('reads CLAUDE.md when AGENTS.md is missing in that directory', async () => {
    await writeFile(join(root, 'CLAUDE.md'), 'claude rules')

    const found = await loadProjectInstructions(root, root)

    expect(found.map(i => i.content)).toEqual(['claude rules'])
  })

  it('prefers AGENTS.md over CLAUDE.md in the same directory', async () => {
    await writeFile(join(root, 'AGENTS.md'), 'agents rules')
    await writeFile(join(root, 'CLAUDE.md'), 'claude rules')

    const found = await loadProjectInstructions(root, root)

    expect(found.map(i => i.content)).toEqual(['agents rules'])
  })

  it('returns nothing when no instruction file exists', async () => {
    expect(await loadProjectInstructions(root, root)).toEqual([])
  })

  it('refuses a target directory outside the workspace', async () => {
    await expect(loadProjectInstructions(join(root, 'src'), root)).rejects.toThrow('outside workspace')
  })
})
