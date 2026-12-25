// ── Shared verification command eligibility ──────────────────────────────────
// Determines whether a shell command counts as verification evidence.
// Rejects compound commands, shell control/pipeline/substitution/redirection/
// background operators, and known help/version/discovery/dry-run-only options.

const COMPOUND_OR_SHELL_META = /[;&|`<>$\\\r\n]/

const DISALLOWED_OPTIONS = /(?:^|\s)(?:--?help|-h|--version|-v|--dry-run|--collect-only|--no-run|--list[\w-]*|--show[\w-]*|--describe|--init|--if-present|--passWithNoTests|--watch(?:All)?)(?:\s|$|=)/i

const ECHO_PRINTF_ONLY = /^\s*(?:echo|printf)\b/i

const ELIGIBLE = new RegExp(
  '^(?:' +
    [
      '(?:npm|pnpm|yarn|bun)\\s+(?:run\\s+)?(?:test(?::[\\w-]+)?|build|typecheck|check|lint)\\b',
      '(?:npx\\s+)?(?:vitest|jest|tsc|eslint)\\b',
      '(?:python(?:3)?\\s+-m\\s+)?(?:pytest|unittest)\\b',
      'node\\s+--test\\b',
      'cargo\\s+(?:test|build|check|clippy)\\b',
      'go\\s+(?:test|build|vet)\\b',
      'make\\s+(?:test|check|build)\\b',
      'git\\s+diff\\s+--check\\b',
    ].join('|') +
  ')',
  'i',
)

/**
 * Splits a command at top-level `&&` (outside quotes). Returns one part for a
 * command without a chain and undefined for unbalanced quotes.
 */
export function splitCheckChain(command: string): string[] | undefined {
  const parts: string[] = []
  let quote = ''
  let start = 0
  for (let i = 0; i < command.length; i++) {
    const char = command[i]
    if (quote) { if (char === quote) quote = ''; continue }
    if (char === "'" || char === '"') quote = char
    else if (char === '&' && command[i + 1] === '&') {
      parts.push(command.slice(start, i).trim())
      start = i + 2
      i++
    }
  }
  if (quote) return undefined
  parts.push(command.slice(start).trim())
  return parts
}

/**
 * A check is one verification command, or several joined by `&&`: the chain
 * stops at the first failure, so its exit status fails exactly when one check
 * fails. Pipelines and other operators stay ineligible because they can hide it.
 */
export function isEligibleCheckCommand(command: string): boolean {
  const parts = splitCheckChain(command)
  if (!parts) return false
  if (parts.length === 1) return isEligibleSingleCheck(command)
  return parts.every(part => part !== '' && isEligibleSingleCheck(part))
}

function isEligibleSingleCheck(command: string): boolean {
  // Shell operators/expansion remain inadmissible even inside quotes. Normalize
  // plain quoted arguments so quoting an option cannot turn discovery into proof.
  let quote = ''
  let normalized = ''
  for (const char of command.trim()) {
    if (char === "'" || char === '"') {
      if (!quote) quote = char
      else if (quote === char) quote = ''
      else normalized += char
    } else normalized += char
  }
  if (quote) return false
  const trimmed = normalized.trim()
  if (!trimmed) return false
  if (ECHO_PRINTF_ONLY.test(trimmed)) return false
  if (COMPOUND_OR_SHELL_META.test(trimmed)) return false
  if (DISALLOWED_OPTIONS.test(trimmed)) return false
  if (/(?:^|\s)--(?:co|collectonly|just-print|recon|question|touch|print-config|env-info)(?:\s|$|=)/i.test(trimmed)) return false
  if (/^make\s/i.test(trimmed) && /(?:^|\s)-[a-zA-Z]*[nqt][a-zA-Z]*(?:\s|$)/.test(trimmed)) return false
  if (/^go\s+(?:test|build|vet)\s/i.test(trimmed) && /(?:^|\s)-n(?:\s|$|=)/.test(trimmed)) return false
  if (/^(?:npx\s+)?vitest\s+(?:list|init)\b/i.test(trimmed)) return false
  return ELIGIBLE.test(trimmed)
}

const FILTER_COMMAND = /^(?:tail|head|grep|rg)(?:\s|$)/
const FILTER_BARE_FORBIDDEN = /[;&<>$`\\()#\r\n]/
const FILTER_DQUOTE_FORBIDDEN = /[$`\\\r\n]/

/** True when `text` has a `#` outside quotes, which would start a shell comment. */
function hasUnquotedHash(text: string): boolean {
  let quote = ''
  for (const char of text) {
    if (quote) { if (char === quote) quote = ''; continue }
    if (char === "'" || char === '"') quote = char
    else if (char === '#') return true
  }
  return false
}

/** Index of the first top-level `|`, or -1; undefined for unbalanced quotes or `||`. */
function findTopLevelPipe(text: string): number | undefined {
  let quote = ''
  let found = -1
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (quote) { if (char === quote) quote = ''; continue }
    if (char === "'" || char === '"') quote = char
    else if (char === '|') {
      if (text[i + 1] === '|') return undefined
      if (found < 0) found = i
    }
  }
  return quote ? undefined : found
}

/** Splits a filter into its pipe stages, or undefined when any stage is not a safe output filter. */
function parseFilterStages(filter: string): string[] | undefined {
  const stages: string[] = []
  let quote = ''
  let start = 0
  const finish = (end: number): boolean => {
    const stage = filter.slice(start, end).trim()
    if (!FILTER_COMMAND.test(stage)) return false
    // Quotes can spell an option another way (`--p""re`), so test the unquoted text.
    if (/^rg\s/.test(stage) && /(?:^|\s)--(?:pre|hostname-bin)(?:\s|=|$)/.test(stage.replace(/['"]/g, ''))) return false
    stages.push(stage)
    return true
  }
  for (let i = 0; i < filter.length; i++) {
    const char = filter[i]
    if (quote === "'") { if (char === "'") quote = ''; continue }
    if (quote === '"') {
      if (char === '"') quote = ''
      else if (FILTER_DQUOTE_FORBIDDEN.test(char)) return undefined
      continue
    }
    if (char === "'" || char === '"') quote = char
    else if (char === '|') {
      if (filter[i + 1] === '|' || !finish(i)) return undefined
      start = i + 1
    } else if (FILTER_BARE_FORBIDDEN.test(char)) return undefined
  }
  if (quote || !finish(filter.length)) return undefined
  return stages
}

/**
 * Splits `check [2>&1] [| filter]` into the plain check and its output filter,
 * so a caller can run the check with its real exit status. The check must be an
 * eligible check chain (only its last link may carry `2>&1`) and every filter
 * stage a harmless `tail`/`head`/`grep`/`rg`. Anything doubtful returns undefined.
 */
export function splitFilteredCheck(command: string): { check: string; lead: string; last: string; filter: string } | undefined {
  if (/[\r\n]/.test(command)) return undefined
  const pipe = findTopLevelPipe(command)
  if (pipe === undefined) return undefined
  const checkText = pipe < 0 ? command : command.slice(0, pipe)
  const filter = pipe < 0 ? '' : command.slice(pipe + 1).trim()
  if (pipe >= 0 && !parseFilterStages(filter)) return undefined

  if (hasUnquotedHash(checkText)) return undefined
  const parts = splitCheckChain(checkText)
  if (!parts) return undefined
  const last = parts[parts.length - 1]
  const plainLast = last.replace(/\s+2>&1$/, '')
  const lead = parts.slice(0, -1).map(part => `${part} && `).join('')
  const check = lead + plainLast
  if (!isEligibleCheckCommand(check)) return undefined
  return { check, lead, last, filter }
}
