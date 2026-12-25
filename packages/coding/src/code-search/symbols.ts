import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { extname } from 'node:path'
import { Language, Parser, type Node, type Tree } from 'web-tree-sitter'
import type { CodeSymbol, SourcePosition, SourceRange, SymbolKind, SymbolProvider } from './types.js'

const require = createRequire(import.meta.url)
type Grammar = 'typescript' | 'tsx' | 'javascript'
const extensions: Record<string, Grammar> = {
  '.ts': 'typescript', '.mts': 'typescript', '.cts': 'typescript', '.tsx': 'tsx',
  '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.jsx': 'javascript',
}
const languages = new Map<Grammar, Promise<Language>>()
let initialization: Promise<void> | undefined

async function grammarLanguage(grammar: Grammar): Promise<Language> {
  initialization ??= Parser.init()
  await initialization
  let language = languages.get(grammar)
  if (!language) {
    language = Language.load(require.resolve(`@vscode/tree-sitter-wasm/wasm/tree-sitter-${grammar}.wasm`))
    languages.set(grammar, language)
  }
  return language
}

export function supportedSource(path: string): boolean {
  return extensions[extname(path).toLowerCase()] !== undefined
}

const declarationKinds: Record<string, SymbolKind> = {
  function_declaration: 'function', generator_function_declaration: 'function', function_signature: 'function',
  class_declaration: 'class', abstract_class_declaration: 'class', interface_declaration: 'interface',
  type_alias_declaration: 'type', enum_declaration: 'enum', method_definition: 'method',
  method_signature: 'method', abstract_method_signature: 'method',
}
const callableTypes = new Set(['arrow_function', 'function_expression', 'generator_function'])
const bindingTypes = new Set(['variable_declarator', 'public_field_definition', 'field_definition'])

interface Declaration { node: Node; name: Node; kind: SymbolKind; body: Node | null }

function declaration(node: Node): Declaration | undefined {
  const name = node.childForFieldName('name')
  if (!name || name.isMissing || !name.text.trim()) return
  const kind = declarationKinds[node.type]
  if (kind) return { node, name, kind, body: node.childForFieldName('body') }
  if (!bindingTypes.has(node.type)) return
  let value = node.childForFieldName('value')
  // Parentheses around an arrow/function do not change its binding.
  while (value?.type === 'parenthesized_expression') value = value.namedChildren[0] ?? null
  if (!value || !callableTypes.has(value.type)) return
  const parent = node.parent
  const rangeNode = parent && ['lexical_declaration', 'variable_declaration'].includes(parent.type)
    && parent.namedChildren.filter(child => child.type === 'variable_declarator').length === 1 ? parent : node
  return {
    node: rangeNode,
    name,
    kind: node.type === 'variable_declarator' ? 'function' : 'method',
    body: value.childForFieldName('body'),
  }
}

function documentation(node: Node, source: string): string {
  let anchor = node
  while (anchor.parent && ['export_statement', 'ambient_declaration'].includes(anchor.parent.type)) anchor = anchor.parent
  const comments: string[] = []
  let previous = anchor.previousNamedSibling
  let start = anchor.startIndex
  while (previous?.type === 'comment') {
    const gap = source.slice(previous.endIndex, start)
    if (!/^\s*$/.test(gap) || (gap.match(/\n/g)?.length ?? 0) > 1) break
    const text = previous.text
    if (text.startsWith('/**')) {
      comments.unshift(text.slice(3, -2).split('\n').map(line => line.replace(/^\s*\* ?/, '').trimEnd()).join('\n').trim())
      break
    }
    if (!text.startsWith('//')) break
    comments.unshift(text.slice(2).trim())
    start = previous.startIndex
    previous = previous.previousNamedSibling
  }
  return comments.join('\n')
}

/** web-tree-sitter string parsing exposes indices in JavaScript UTF-16 units. */
function rangeResolver(source: string): (node: Node) => SourceRange {
  const starts = [0]
  for (let index = source.indexOf('\n'); index !== -1; index = source.indexOf('\n', index + 1)) starts.push(index + 1)
  const position = (offset: number): SourcePosition => {
    let low = 0
    let high = starts.length
    while (low + 1 < high) {
      const middle = (low + high) >>> 1
      if (starts[middle] <= offset) low = middle
      else high = middle
    }
    return { line: low, character: offset - starts[low] }
  }
  return node => ({ start: position(node.startIndex), end: position(node.endIndex) })
}

export class TreeSitterSymbolProvider implements SymbolProvider {
  async symbols(path: string, source: string): Promise<CodeSymbol[]> {
    const grammar = extensions[extname(path).toLowerCase()]
    if (!grammar) return []
    const language = await grammarLanguage(grammar)
    const parser = new Parser()
    let tree: Tree | null = null
    try {
      parser.setLanguage(language)
      tree = parser.parse(source)
      if (!tree) throw new Error(`Tree-sitter could not parse ${path}`)
      const hash = createHash('sha256').update(source).digest('hex')
      const range = rangeResolver(source)
      const symbols: CodeSymbol[] = []
      const pending: { node: Node; scope: string }[] = [{ node: tree.rootNode, scope: '' }]
      while (pending.length) {
        const { node, scope } = pending.pop()!
        const item = declaration(node)
        let childScope = scope
        if (item) {
          const name = item.name.text
          const qualifiedName = scope ? `${scope}.${name}` : name
          const symbolRange = range(item.node)
          const signatureEnd = item.body?.startIndex ?? item.node.endIndex
          symbols.push({
            id: createHash('sha256').update(JSON.stringify([path, symbolRange, item.kind, hash])).digest('hex'),
            path, language: grammar, name, qualifiedName, kind: item.kind,
            range: symbolRange, selectionRange: range(item.name),
            signature: source.slice(item.node.startIndex, signatureEnd).trim().replace(/;$/, '').slice(0, 500),
            documentation: documentation(item.node, source).slice(0, 1200),
            snippet: source.slice(item.node.startIndex, item.node.endIndex).slice(0, 1600),
            contentHash: hash,
          })
          childScope = qualifiedName
        }
        const children = node.namedChildren
        for (let index = children.length - 1; index >= 0; index--) pending.push({ node: children[index], scope: childScope })
      }
      return symbols
    } finally {
      tree?.delete()
      parser.delete()
    }
  }
}
