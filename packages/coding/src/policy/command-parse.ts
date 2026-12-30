import { basename } from 'node:path'
import { simpleCommands } from './command-rules.ts'

export const SHELLS = new Set('sh bash zsh dash ksh fish ash'.split(' '))
/** They run the command that follows them. The value: options that take a value of their own. */
const WRAPPERS: Record<string, RegExp> = {
  command: /^$/,
  builtin: /^$/,
  exec: /^-a$/,
  nohup: /^$/,
  time: /^-[fo]$/,
  nice: /^-n$/,
  ionice: /^-[cn]$/,
  setsid: /^$/,
  stdbuf: /^-[ioe]$/,
  env: /^-[uCS]$/,
  timeout: /^-[ks]$/,
  xargs: /^-[aEIdLnPs]$/,
  watch: /^-n$/,
  busybox: /^$/,
  caffeinate: /^$/,
  npx: /^(-p|--package)$/,
  bunx: /^$/,
}
const KEYWORDS = new Set('if then elif else fi while until do done ! { } [ [[ time'.split(' '))

/** Every command that would run, also inside `sh -c`, `xargs` and the like: as it stands there and without what wraps it. Undefined when that cannot be told. */
export function commandsIn(command: string, depth = 0): string[] | undefined {
  const simple = simpleCommands(command)
  if (!simple) return undefined
  const found: string[] = []
  for (const { words: all } of simple) {
    const { program, args } = unwrap(all)
    const inner = innerCommand(program, args)
    const nested = inner === undefined ? [] : depth < 5 ? commandsIn(inner, depth + 1) : undefined
    // A program that only the shell knows could be any.
    if (!nested || /[$\u0000]/.test(program)) return undefined
    found.push(all.join(' '), [program, ...args].join(' '), ...nested)
  }
  return found
}

export function unwrap([...rest]: string[]): { program: string; args: string[]; viaXargs: boolean } {
  let viaXargs = false
  for (;;) {
    while (rest.length && (/^\w+\+?=/.test(rest[0]) || KEYWORDS.has(rest[0]))) rest.shift()
    const program = basename(rest[0] ?? '').toLowerCase()
    const takesValue = Object.hasOwn(WRAPPERS, program) ? WRAPPERS[program] : undefined
    if (!takesValue || rest.length === 1) return { program, args: rest.slice(1), viaXargs }
    const all = rest.slice(1)
    viaXargs ||= program === 'xargs'
    rest.shift()
    while (rest[0]?.startsWith('-') || (program === 'env' && /^\w+=/.test(rest[0] ?? ''))) if (takesValue.test(rest.shift()!)) rest.shift()
    if (program === 'timeout') rest.shift()
    if (!rest.length) return { program, args: all, viaXargs }
  }
}

export function innerCommand(program: string, args: string[]): string | undefined {
  if (program === 'eval') return args.join(' ')
  if (SHELLS.has(program)) {
    const at = args.findIndex(arg => /^-\w*c$/.test(arg))
    return at < 0 ? undefined : (args[at + 1] ?? '')
  }
  if (program === 'find' || program === 'fd') {
    const at = args.findIndex(arg => /^(-exec|-execdir|-ok|-okdir|-x|--exec)$/.test(arg))
    return at < 0
      ? undefined
      : args
          .slice(at + 1)
          .filter(arg => arg !== '{}' && arg !== ';' && arg !== '+')
          .map(quote)
          .join(' ')
  }
  return undefined
}
const quote = (word: string) => `'${word.replaceAll("'", `'\\''`)}'`
