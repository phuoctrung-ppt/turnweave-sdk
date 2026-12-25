/**
 * Small, conservative shell-command parsing used by auto-approve rules and the
 * command guard. It never tries to understand full shell syntax: anything it
 * cannot read with certainty is reported as "complex" so callers fall back to
 * asking the user.
 */

/** Characters that start expansion, redirection, sub-shells or command lists. */
const SHELL_CONTROL = /[;&|<>`$(){}\n\r\\]/

/** True when the command uses pipes, lists, redirection, substitution or escapes. */
export function hasShellControl(command: string): boolean {
  return SHELL_CONTROL.test(command.replace(/'[^']*'/g, "''"))
}

/**
 * Split into words, honoring single and double quotes. Returns undefined when
 * the command contains shell control characters or unbalanced quotes, or, with
 * `allowGlobs: false`, an unquoted glob character (`*`, `?`, `[`) the shell
 * would expand.
 */
export function tokenize(command: string, options: { allowGlobs?: boolean } = {}): string[] | undefined {
  if (hasShellControl(command)) return undefined
  const allowGlobs = options.allowGlobs ?? true
  const words: string[] = []
  let current = ''
  let inWord = false
  let quote: '"' | "'" | undefined
  for (const char of command) {
    if (quote) {
      if (char === quote) quote = undefined
      else current += char
      continue
    }
    if (char === '"' || char === "'") { quote = char; inWord = true; continue }
    if (/\s/.test(char)) {
      if (inWord) { words.push(current); current = ''; inWord = false }
      continue
    }
    if (!allowGlobs && (char === '*' || char === '?' || char === '[')) return undefined
    current += char
    inWord = true
  }
  if (quote) return undefined
  if (inWord) words.push(current)
  return words
}

/** Split a command into simple segments on `;`, `&&`, `||`, `|`, `&` and newlines (outside single quotes). */
export function splitSegments(command: string): string[] {
  const masked = command.replace(/'[^']*'/g, match => ' '.repeat(match.length))
  const segments: string[] = []
  let start = 0
  for (let i = 0; i < masked.length; i++) {
    const char = masked[i]
    if (char === ';' || char === '\n' || char === '|' || char === '&') {
      segments.push(command.slice(start, i))
      if ((char === '|' || char === '&') && masked[i + 1] === char) i++
      start = i + 1
    }
  }
  segments.push(command.slice(start))
  return segments.map(segment => segment.trim()).filter(Boolean)
}

function normalize(command: string): string {
  return command.trim().replace(/\s+/g, ' ')
}

/**
 * Match a rule pattern against a whole command. `npm test` matches exactly;
 * a trailing ` *` (e.g. `git log *`) also matches the prefix followed by any
 * arguments. Compound commands never match, so `npm test && rm -rf x` cannot
 * ride on an allow rule for `npm test`.
 */
export function matchesCommandPattern(pattern: string, command: string): boolean {
  if (hasShellControl(command)) return false
  const target = normalize(command)
  const rule = normalize(pattern)
  if (rule === '*') return true
  if (rule.endsWith(' *')) {
    const prefix = rule.slice(0, -2)
    return target === prefix || target.startsWith(`${prefix} `)
  }
  return target === rule
}

/** Deny rules are checked against every simple segment as well as the whole command. */
export function anySegmentMatches(pattern: string, command: string): boolean {
  const rule = normalize(pattern)
  const prefix = rule.endsWith(' *') ? rule.slice(0, -2) : undefined
  return [command, ...splitSegments(command)].some(segment => {
    const target = normalize(segment)
    if (rule === '*') return true
    return prefix !== undefined ? target === prefix || target.startsWith(`${prefix} `) : target === rule
  })
}

// ── Read-only command allowlist ──────────────────────────────────────────────

type ArgCheck = (args: string[]) => boolean

const noFlags = (...forbidden: string[]): ArgCheck => args => !args.some(arg =>
  forbidden.some(flag => arg === flag || arg.startsWith(`${flag}=`)))

const GIT_FORBIDDEN = ['--output', '--ext-diff', '--textconv', '--exec', '--upload-pack']

const READ_ONLY_COMMANDS: Record<string, ArgCheck> = {
  pwd: () => true,
  ls: () => true,
  cat: () => true,
  head: () => true,
  tail: noFlags('-f', '-F', '--follow'),
  wc: () => true,
  stat: () => true,
  du: () => true,
  tree: noFlags('-o'),
  grep: () => true,
  egrep: () => true,
  fgrep: () => true,
  // --pre runs an arbitrary program per file; -z/--search-zip runs decompressors.
  rg: noFlags('--pre', '--pre-glob', '-z', '--search-zip'),
}

/** git subcommands that only read the repository. */
const READ_ONLY_GIT = new Set(['status', 'diff', 'log', 'show', 'blame', 'ls-files', 'rev-parse', 'shortlog'])

/**
 * True for a single simple command that only reads files inside the working
 * directory: no shell control, no absolute or home paths, no `..` segments,
 * and no flag that writes output or runs another program.
 */
export function isReadOnlyCommand(command: string): boolean {
  // Globs could expand to paths outside the working directory (e.g. `.*`).
  const words = tokenize(command, { allowGlobs: false })
  if (!words || words.length === 0) return false
  // VAR=value prefixes change the environment of the command.
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) return false
  const [name, ...args] = words
  if (args.some(arg => escapesWorkingDirectory(arg))) return false
  if (name === 'git') {
    const [sub, ...rest] = args
    // Global options such as -c or -C change config or directory; ask instead.
    if (!sub || sub.startsWith('-') || !READ_ONLY_GIT.has(sub)) return false
    return noFlags(...GIT_FORBIDDEN)(rest)
  }
  const check = Object.hasOwn(READ_ONLY_COMMANDS, name) ? READ_ONLY_COMMANDS[name] : undefined
  return check ? check(args) : false
}

function escapesWorkingDirectory(arg: string): boolean {
  const value = arg.includes('=') && arg.startsWith('-') ? arg.slice(arg.indexOf('=') + 1) : arg
  if (value.startsWith('/') || value.startsWith('~')) return true
  return value.split(/[\\/]/).includes('..')
}
