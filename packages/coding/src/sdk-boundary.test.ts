import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, normalize, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import manifest from '../package.json' with { type: 'json' }

const SRC = dirname(fileURLToPath(import.meta.url))
/** Files at the package root that are not part of the scanned SDK surface. */
const HOST = ['test-setup.ts', 'sdk-boundary.test.ts']
const UI_PACKAGE = /^(ink|react|commander)(\/|$)|^ink-/

function sdkFiles(dir = SRC): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    if (dir === SRC && HOST.includes(entry.name)) return []
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === 'fixtures' ? [] : sdkFiles(path)
    return /\.tsx?$/.test(entry.name) && !/\.test\.|test-support/.test(entry.name) ? [relative(SRC, path)] : []
  })
}

function violations(file: string): string[] {
  const source = readFileSync(join(SRC, file), 'utf8')
  const found: string[] = []
  for (const [, from, dynamic] of source.matchAll(/from\s+['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    const target = from ?? dynamic
    if (UI_PACKAGE.test(target)) found.push(`${file}: imports ${target}`)
    if (target.startsWith('.')) {
      const top = normalize(join(dirname(file), target)).split('/')[0]
      if (top === '..') found.push(`${file}: imports outside the SDK package ${target}`)
    }
  }
  if (source.includes('process.argv')) found.push(`${file}: reads process.argv`)
  return found
}

/** Violations still to fix. Each task that fixes one removes its line; this list only shrinks. */
const KNOWN: string[] = []

describe('SDK boundary', () => {
  it('keeps SDK code away from UI packages, process.argv and the CLI/TUI host', () => {
    expect(sdkFiles().flatMap(violations).sort()).toEqual(KNOWN)
  })

  it('declares no UI or CLI packages', () => {
    expect(Object.keys(manifest.dependencies ?? {}).filter(name => UI_PACKAGE.test(name))).toEqual([])
  })
})
