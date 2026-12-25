/** One simple command: its words without their quotes, and the files that it writes to with `>`. */
export interface Simple {
  words: string[]
  writes: string[]
  /** Its input comes from a pipe. */
  piped: boolean
}

/** Stands in a word for something that only the shell knows, such as `$(date)`. */
export const UNKNOWN = '\u0000'

/**
 * Splits a command the way sh does, as far as that is needed to see which programs it names. Substitutions count as commands of their own.
 * Undefined when it cannot be told, for example with a quote that never ends.
 */
export function simpleCommands(source: string, depth = 0): Simple[] | undefined {
  if (depth > 5) return undefined
  const found: Simple[] = []
  let current: Simple = { words: [], writes: [], piped: false }
  let word: string | undefined
  let redirect: 'write' | 'read' | undefined

  const endWord = () => {
    if (word === undefined) return
    if (redirect === 'write') current.writes.push(word)
    // What it reads matters like an argument.
    else current.words.push(word)
    word = redirect = undefined
  }
  const endCommand = (piped = false) => {
    endWord()
    if (current.words.length || current.writes.length) found.push(current)
    current = { words: [], writes: [], piped }
  }
  /** Reads `$(...)` or backticks from `at` on and returns where it ends. */
  const substitution = (at: number): number | undefined => {
    let end: number
    if (source[at] === '`') {
      end = at + 1
      while (end < source.length && source[end] !== '`') end += source[end] === '\\' ? 2 : 1
    } else {
      let open = 0
      end = at
      for (; end < source.length; end++) {
        if (source[end] === '(') open++
        else if (source[end] === ')' && --open === 0) break
      }
    }
    if (end >= source.length) return undefined
    const inner = simpleCommands(source.slice(source[at] === '`' ? at + 1 : source.indexOf('(', at) + 1, end), depth + 1)
    if (!inner) return undefined
    found.push(...inner)
    return end
  }

  for (let i = 0; i < source.length; i++) {
    const char = source[i]
    if (char === '\\') {
      if (source[++i] !== '\n') word = (word ?? '') + (source[i] ?? '')
    } else if (char === "'") {
      const end = source.indexOf("'", i + 1)
      if (end < 0) return undefined
      word = (word ?? '') + source.slice(i + 1, end)
      i = end
    } else if (char === '"') {
      word ??= ''
      for (i++; source[i] !== '"'; i++) {
        if (i >= source.length) return undefined
        if (source[i] === '\\' && /["\\$`\n]/.test(source[i + 1] ?? '')) {
          if (source[++i] !== '\n') word += source[i]
        } else if (source[i] === '`' || source.startsWith('$(', i)) {
          const end = substitution(i)
          if (end === undefined) return undefined
          word += UNKNOWN
          i = end
        } else word += source[i]
      }
    } else if (char === '`' || source.startsWith('$(', i) || source.startsWith('<(', i) || source.startsWith('>(', i)) {
      const end = substitution(i)
      if (end === undefined) return undefined
      word = (word ?? '') + UNKNOWN
      i = end
    } else if (source.startsWith("$'", i)) return undefined
    else if (source.startsWith('<<', i) && source[i + 2] !== '<') return undefined
    else if (char === '#' && word === undefined) {
      while (i + 1 < source.length && source[i + 1] !== '\n') i++
    } else if (char === '>' || char === '<') {
      // The number in `2>` is no argument.
      if (word !== undefined && /^\d+$/.test(word)) word = undefined
      endWord()
      while (/[<>|]/.test(source[i + 1] ?? '')) i++
      if (source[i + 1] === '&') {
        i++
        while (/[\d-]/.test(source[i + 1] ?? '')) i++
      } else redirect = char === '>' ? 'write' : 'read'
    } else if (char === '&' && source[i + 1] === '>') endWord()
    else if (char === '|') {
      const piped = source[i + 1] !== '|'
      if (!piped || source[i + 1] === '&') i++
      endCommand(piped)
    } else if (/[;&\n()]/.test(char)) endCommand()
    else if (/\s/.test(char)) endWord()
    else word = (word ?? '') + char
  }
  endCommand()
  return found
}
