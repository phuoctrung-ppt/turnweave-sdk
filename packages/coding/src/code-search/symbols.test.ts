import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { supportedSource, TreeSitterSymbolProvider } from './symbols.js'

describe('TreeSitterSymbolProvider', () => {
  const provider = new TreeSitterSymbolProvider()

  it('extracts declarations, nested methods, docs and bound arrows from a real TypeScript AST', async () => {
    const source = `/** Sends greetings. */
export class Greeter {
  /** Greet a person.
   * @param name the person
   */
  greet(name: string): string { return 'Hi ' + name }
  /** Bound handler. */
  handler = (event: string) => event
}
export interface Options { /** Runs work. */ run(value: number): void }
export type Label = string | number
export enum State { Ready, Done }
/** Adds one. */
export const increment = (n: number): number => n + 1
export function outer() { function inner() { return 1 }; return inner() }
const text = 'function fake() {}'
// function commented() {}
`
    const symbols = await provider.symbols('src/greetings.ts', source)
    expect(symbols.map(s => [s.qualifiedName, s.kind])).toEqual([
      ['Greeter', 'class'], ['Greeter.greet', 'method'], ['Greeter.handler', 'method'],
      ['Options', 'interface'], ['Options.run', 'method'], ['Label', 'type'], ['State', 'enum'],
      ['increment', 'function'], ['outer', 'function'], ['outer.inner', 'function'],
    ])
    expect(symbols[0].documentation).toBe('Sends greetings.')
    expect(symbols[1].documentation).toBe('Greet a person.\n@param name the person')
    expect(symbols[1].signature).toBe('greet(name: string): string')
    expect(symbols[2].documentation).toBe('Bound handler.')
    expect(symbols.find(s => s.name === 'increment')?.documentation).toBe('Adds one.')
    expect(symbols.every(s => s.language === 'typescript' && s.path === 'src/greetings.ts')).toBe(true)
    expect(symbols.every(s => s.contentHash === createHash('sha256').update(source).digest('hex'))).toBe(true)
  })

  it('reports UTF-16 ranges, complete bodies, and stable content-sensitive identifiers', async () => {
    const source = '/* 😀 */ const café = (x: string) => {\n  return x + "😀"\n}\n'
    const [symbol] = await provider.symbols('unicode.ts', source)
    expect(symbol.name).toBe('café')
    expect(symbol.selectionRange).toEqual({ start: { line: 0, character: 15 }, end: { line: 0, character: 19 } })
    expect(symbol.range).toEqual({ start: { line: 0, character: 9 }, end: { line: 2, character: 1 } })
    expect(symbol.snippet).toContain('return x + "😀"')
    expect((await provider.symbols('unicode.ts', source))[0].id).toBe(symbol.id)
    expect((await provider.symbols('unicode.ts', source + '\n'))[0].id).not.toBe(symbol.id)
    expect((await provider.symbols('other.ts', source))[0].id).not.toBe(symbol.id)
  })

  it.each([
    ['view.tsx', 'export const View = () => <div>Hello</div>', 'tsx'],
    ['view.jsx', 'export const View = () => <div>Hello</div>', 'javascript'],
    ['work.js', 'export function work() { return 1 }', 'javascript'],
    ['work.mjs', 'export function work() { return 1 }', 'javascript'],
    ['work.cts', 'export function work(): number { return 1 }', 'typescript'],
  ])('loads the grammar for %s', async (path, source, language) => {
    expect(supportedSource(path)).toBe(true)
    const symbols = await provider.symbols(path, source)
    expect(symbols).toHaveLength(1)
    expect(symbols[0].language).toBe(language)
  })

  it('skips unsupported files without claiming a parser result', async () => {
    expect(supportedSource('note.md')).toBe(false)
    expect(await provider.symbols('note.md', 'function fake() {}')).toEqual([])
  })

  it('bounds large snippets and recovers useful declarations from incomplete syntax', async () => {
    const symbols = await provider.symbols('partial.ts', `function valid() { return '${'x'.repeat(2200)}' }\nfunction unfinished(x: string) {\n`)
    const valid = symbols.find(s => s.name === 'valid')!
    expect(valid).toBeDefined()
    expect(valid.snippet.length).toBeLessThanOrEqual(1600)
    expect(valid.snippet).toContain('function valid()')
    expect(symbols.every(s => s.name.length > 0 && s.range.end.line >= s.range.start.line)).toBe(true)
  })
  it('bounds documentation before it enters a tool response or index', async () => {
    const [symbol] = await provider.symbols('docs.ts', `/** ${'x'.repeat(6000)} */\nexport function documented() {}`)
    expect(symbol.documentation.length).toBeLessThanOrEqual(1200)
    expect(symbol.documentation).toContain('xxx')
  })

})
