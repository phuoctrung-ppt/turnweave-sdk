import { isAbsolute, relative, resolve } from 'node:path'

/** Programs that test a project, and end with an exit code that tells how it went. */
const CHECKS = new RegExp(
  `^(?:${[
    '(?:npm|pnpm|yarn|bun)\\s+(?:run\\s+)?(?:test|build|type-?check|check|lint|format:check)(?::[\\w-]+)*(?![\\w:-])',
    '(?:(?:npx|bunx|pnpm exec|yarn)\\s+|(?:\\./)?node_modules/\\.bin/)?(?:vitest|jest|mocha|ava|tsc|eslint|biome (?:check|ci|lint)|prettier\\s+(?:\\S+\\s+)*(?:--check|-c)|playwright test)(?![\\w:-])',
    'node\\s+(?:(?:--(?:import|require|loader|experimental-loader|conditions|env-file)|-r|-C)\\s+[^\\s-]\\S*\\s+|--[\\w-]+(?:=\\S+)?\\s+)*--test(?![\\w:-])',
    '(?:npx\\s+|(?:\\./)?node_modules/\\.bin/)?tsx\\s+--test(?![\\w:-])',
    'deno\\s+(?:test|check|lint)\\b',
    '(?:(?:uv|poetry)\\s+run\\s+)?(?:python3?\\s+-m\\s+)?(?:pytest|unittest|mypy|pyright|ruff check)(?![\\w:-])',
    'cargo\\s+(?:test|build|check|clippy)\\b',
    'go\\s+(?:test|build|vet)\\b',
    'make\\s+(?:test|check|build|lint)\\b',
    '(?:mvn|\\./mvnw)\\s+(?:-\\S+\\s+)*(?:test|verify|compile)\\b',
    '(?:gradle|\\./gradlew)\\s+(?:-\\S+\\s+)*(?:test|check|build)\\b',
    'dotnet\\s+(?:test|build)\\b',
    '(?:bundle\\s+exec\\s+)?rspec\\b',
    '(?:\\./)?(?:vendor/bin/)?phpunit\\b',
    'git\\s+diff\\s+--check(?![\\w-])',
  ].join('|')})`,
)
/** With these a program only shows something, or passes without a test. */
const TESTS_NOTHING =
  /\s(?:--?help|-h|--version|--dry-run|--collect-?only|--co|--no-run|--list[\w-]*|--show[\w-]*|--describe|--init|--if-present|--passWithNoTests|--watch(?:All)?|--just-print|--recon|--question|--touch|--print-config|--env-info)(?=[\s=]|$)/i

/** Variables set for the command. What the shell puts into such a value cannot become a word of the command. */
const VARIABLES = /^\s*(?:\w+=(?:"(?:[^"`\\$]|\$\w)*"|'[^']*'|(?:[^\s"'`\\$;&|<>()#]|\$\w)*)\s+)+/

/** Splits at `&&`. Undefined when the shell would do anything else, because then the exit code may be that of something else. */
function chain(command: string): string[] | undefined {
  const parts = ['']
  let quote = ''
  const text = command.trim()
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    // What the shell replaces inside quotes, it could replace by anything.
    if (/[`$\\\r\n]/.test(char)) return undefined
    if (quote) {
      if (char === quote) quote = ''
      else parts[parts.length - 1] += char
    } else if (char === "'" || char === '"') quote = char
    else if (text.startsWith('&&', i)) {
      parts.push('')
      i++
    } else if (text.startsWith('2>&1', i) && /\s/.test(text[i - 1] ?? '') && /^(\s*$|\s*&&)/.test(text.slice(i + 4))) i += 3
    else if (/[;&|<>()#]/.test(char)) return undefined
    else parts[parts.length - 1] += char
  }
  return quote ? undefined : parts.map(part => part.trim())
}

/**
 * Whether the exit code of this command tells if the project is in order: a run of tests, a type check, a linter or a build, or several joined
 * by `&&`. Not with a pipe or `;`, which hide a failure. `cwd`: where the command starts.
 */
export function isCheckCommand(command: string, cwd: string): boolean {
  const parts = chain(command.replace(VARIABLES, ''))?.filter(part => {
    const [program, to, ...more] = part.split(/\s+/)
    if (program !== 'cd' || !to || more.length || to.startsWith('~')) return true
    const way = relative(cwd, resolve(cwd, to))
    return way.startsWith('..') || isAbsolute(way)
  })
  return !!parts?.length && parts.every(isCheck)
}

function isCheck(part: string): boolean {
  const command = part.replace(/^(?:\w+=\S*\s+)+/, '')
  if (!CHECKS.test(command) || TESTS_NOTHING.test(command)) return false
  if (/^(?:npx\s+)?vitest\s+(?:list|init)\b/.test(command)) return false
  // The version for some, and more output for others.
  if (/\s-v(?=\s|$)/i.test(command) && !/pytest|unittest|^(?:go|cargo|rspec|mypy|dotnet)\b/.test(command)) return false
  if (/^make\s/.test(command) && /\s-[a-z]*[nqt][a-z]*(?=\s|$)/i.test(command)) return false
  return !(/^go\s/.test(command) && /\s-n(?=[\s=]|$)/.test(command))
}
