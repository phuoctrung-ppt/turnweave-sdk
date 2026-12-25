import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { expect, it } from 'vitest'

const root = resolve('packages/coding/src')
/** What each directory may use. Rules know nothing of tools, so that they can be tested and used without them. */
const allowed: Record<string, string[]> = {
  messages: [],
  config: ['messages'],
  workspace: ['messages'],
  policy: ['messages', 'workspace'],
  tools: ['config', 'messages', 'policy', 'workspace'],
  prompts: ['messages', 'workspace'],
  skills: ['messages', 'tools', 'workspace'],
  '.': ['config', 'messages', 'policy', 'prompts', 'skills', 'tools', 'workspace'],
}

it('each directory uses only what lies below it, and the gateway only by its public name', () => {
  const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(path => path.endsWith('.ts'))
  expect(files.length).toBeGreaterThan(10)
  for (const file of files) {
    const from = dirname(file)
    expect(Object.keys(allowed), file).toContain(from)
    for (const [, specifier] of readFileSync(join(root, file), 'utf8').matchAll(/(?:from\s+|import\s*\(?\s*)['"]([^'"]+)['"]/g)) {
      if (!specifier.startsWith('.')) expect(specifier, file).not.toMatch(/^@turnweave\/(?!gateway$)/)
      else
        expect([from, ...allowed[from]], `${file} uses ${specifier}`).toContain(dirname(relative(root, resolve(root, from, specifier))).split(sep)[0])
    }
  }
})
