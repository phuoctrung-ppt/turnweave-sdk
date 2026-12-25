import { createHash } from 'crypto'
import { closeSync, openSync, readFileSync, readSync, statSync } from 'fs'
import { SKILL_MESSAGES as MSG } from '../messages/skills.js'

// Catalog scans read only the start of the file for frontmatter; the skill body is lazy-loaded.
// The limit also blocks huge frontmatter or files without a closing line.
export const SKILL_FRONTMATTER_LIMIT = 64 * 1024
export const SKILL_BODY_LIMIT = 2 * 1024 * 1024
export const SKILL_NAME_MAX = 64
export const SKILL_DESCRIPTION_MAX = 1024
export const SKILL_WHEN_TO_USE_MAX = 1024

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const KEY_LINE_PATTERN = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/
const LIST_KEYS = new Set(['allowed-tools', 'auto-load'])
const DELIMITER_PATTERN = /^---\s*$/
// Supports >, |, >-, |+, >2... Chomping/indent does not change content after the description is trimmed.
const BLOCK_INDICATOR_PATTERN = /^([>|])([+-]?)(\d*)\s*(?:#.*)?$/

export class SkillParseError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SkillParseError'
  }
}

export interface SkillFrontmatter {
  name: string
  description: string
  whenToUse?: string
  disableModelInvocation?: boolean
  userInvocable?: boolean
  allowedTools?: string[]
  /** Keywords/phrases (lowercase, NFC) that make the runtime load this skill for a matching message. */
  autoLoad?: string[]
  /** Name of the skill this one adds to; it is loaded together with that skill. */
  extends?: string
}

export interface SkillFrontmatterDefaults {
  /** Claude Code fallback: name of the directory containing SKILL.md. */
  directoryName?: string
  /** Claude Code fallback: first non-empty line of the body. */
  firstBodyLine?: string
}

export interface SkillFrontmatterSource {
  /** Lines between the two `---` lines, excluding the body. */
  lines: string[]
  /** Hash of the frontmatter alone: changing the body does not change the fingerprint. */
  fingerprint: string
  /** First body line with heading markers stripped; only used when description is missing. */
  firstBodyLine?: string
  /** True when frontmatter has a description key, even with an empty value. */
  hasDescription: boolean
  /** Index of the first body line in the file (0-based), used to lazy-load the body. */
  bodyStartLine: number
}

interface Field {
  key: string
  inline: string
  continuation: string[]
}

/**
 * Read the start of SKILL.md and split off the frontmatter without loading the body.
 * Structural errors throw SkillParseError so the registry can report and skip that skill.
 */
export function readSkillFrontmatter(path: string): SkillFrontmatterSource {
  const size = statSync(path).size
  const limit = Math.min(size, SKILL_FRONTMATTER_LIMIT)
  const buffer = Buffer.alloc(limit)
  const fd = openSync(path, 'r')
  let bytesRead: number
  try {
    bytesRead = readSync(fd, buffer, 0, limit, 0)
  } finally {
    closeSync(fd)
  }

  const text = buffer.subarray(0, bytesRead).toString('utf-8').replace(/^\uFEFF/, '')
  const lines = text.split(/\r?\n/)
  // The last read may stop mid-line; drop the partial line so a closing delimiter is not misread.
  const truncated = size > SKILL_FRONTMATTER_LIMIT
  const completeLines = truncated ? lines.slice(0, -1) : lines

  if (!DELIMITER_PATTERN.test(completeLines[0] ?? '')) {
    throw new SkillParseError(MSG.mustStartWithFrontmatter)
  }

  // The closing line must be at column 0; `  ---` inside a block scalar is content, not the end.
  const closing = completeLines.findIndex((line, index) => index > 0 && DELIMITER_PATTERN.test(line))
  if (closing === -1) {
    throw new SkillParseError(truncated
      ? MSG.frontmatterTooLarge(SKILL_FRONTMATTER_LIMIT)
      : MSG.frontmatterMissingClose)
  }

  const frontmatterLines = completeLines.slice(1, closing)
  const fingerprint = createHash('sha256').update(frontmatterLines.join('\n')).digest('hex')
  const bodyLines = completeLines.slice(closing + 1)
  const firstBodyLine = bodyLines
    .map(line => line.replace(/^#+\s*/, '').trim())
    .find(line => line !== '')

  return {
    lines: frontmatterLines,
    fingerprint,
    ...(firstBodyLine !== undefined && { firstBodyLine }),
    hasDescription: frontmatterLines.some(line => /^description\s*:/.test(line)),
    bodyStartLine: closing + 1,
  }
}

export function parseSkillFrontmatter(
  lines: string[],
  defaults?: SkillFrontmatterDefaults,
): SkillFrontmatter {
  const fields = readFields(lines)

  const name = requiredOrFallback(fields, 'name', defaults?.directoryName)
  if (name.length > SKILL_NAME_MAX) {
    throw new SkillParseError(MSG.nameTooLong(SKILL_NAME_MAX))
  }
  if (!NAME_PATTERN.test(name)) {
    throw new SkillParseError(MSG.invalidName)
  }

  const description = requiredOrFallback(fields, 'description', defaults?.firstBodyLine)
  if (description.length > SKILL_DESCRIPTION_MAX) {
    throw new SkillParseError(MSG.descriptionTooLong(SKILL_DESCRIPTION_MAX))
  }

  const whenToUse = optionalString(fields, 'when_to_use')
  if (whenToUse !== undefined && whenToUse.length > SKILL_WHEN_TO_USE_MAX) {
    throw new SkillParseError(MSG.whenToUseTooLong(SKILL_WHEN_TO_USE_MAX))
  }
  const disableModelInvocation = optionalBoolean(fields, 'disable-model-invocation')
  const userInvocable = optionalBoolean(fields, 'user-invocable')
  const allowedTools = parseAllowedTools(fields.get('allowed-tools'))
  const autoLoad = parseAutoLoad(fields.get('auto-load'))
  const extendsName = optionalString(fields, 'extends')
  if (extendsName !== undefined && !NAME_PATTERN.test(extendsName)) {
    throw new SkillParseError(MSG.invalidExtends)
  }

  return {
    name,
    description,
    ...(whenToUse !== undefined && { whenToUse }),
    ...(disableModelInvocation !== undefined && { disableModelInvocation }),
    ...(userInvocable !== undefined && { userInvocable }),
    ...(allowedTools !== undefined && { allowedTools }),
    ...(autoLoad !== undefined && { autoLoad }),
    ...(extendsName !== undefined && { extends: extendsName }),
  }
}

/**
 * Read the body of a chosen skill. Only called by load_skill; catalog scans never use it.
 * The size limit keeps one broken skill from pulling a huge file into context.
 */
export function readSkillBody(path: string): string {
  const source = readSkillFrontmatter(path)
  const size = statSync(path).size
  if (size > SKILL_BODY_LIMIT) {
    throw new SkillParseError(MSG.bodyTooLarge(SKILL_BODY_LIMIT))
  }
  const text = readFileSync(path, 'utf-8')
  return text.split(/\r?\n/).slice(source.bodyStartLine).join('\n')
}

function readFields(lines: string[]): Map<string, string> {
  const fields = new Map<string, Field>()
  let current: Field | undefined
  let blockIndent: number | undefined
  let skipNested = false

  lines.forEach((line, index) => {
    if (line.trim() === '') {
      // Blank lines inside a block scalar preserve paragraphs; outside a block they are skipped.
      if (current && current.continuation.length > 0 && !skipNested) current.continuation.push('')
      return
    }

    const indented = /^\s/.test(line)
    const inBlockScalar = current !== undefined && BLOCK_INDICATOR_PATTERN.test(current.inline)

    // A line at column 0 is always a new key or a comment; block scalars must be indented.
    if (!indented) {
      if (line.trimStart().startsWith('#')) return

      const match = KEY_LINE_PATTERN.exec(line)
      if (!match) throw new SkillParseError(MSG.notKeyValue(index + 1))

      const [, key, rawValue] = match
      if (fields.has(key)) throw new SkillParseError(MSG.duplicateKey(key))
      if (key === 'name' || key === 'description') {
        if (rawValue.trim().startsWith('[') || rawValue.trim().startsWith('{')) {
          throw new SkillParseError(MSG.nestedYamlUnsupported(key))
        }
      }

      current = { key, inline: rawValue.trim(), continuation: [] }
      blockIndent = undefined
      // Claude Code allows metadata as a nested map; it is not part of the catalog, so skip it.
      skipNested = key === 'metadata'
      fields.set(key, current)
      return
    }

    if (skipNested) return

    const indent = line.length - line.trimStart().length

    if (inBlockScalar && current) {
      if (blockIndent === undefined) {
        // The first content line decides the indentation, even when it starts with '#'.
        blockIndent = indent
        current.continuation.push(line.trim())
        return
      }
      if (indent < blockIndent) {
        // End of the block scalar: a less-indented line can only be a comment.
        if (line.trimStart().startsWith('#')) return
        throw new SkillParseError(MSG.blockIndentMismatch(index + 1))
      }
      current.continuation.push(line.trim())
      return
    }

    // allowed-tools and auto-load support a YAML list; other keys still accept scalars only.
    if (current !== undefined && LIST_KEYS.has(current.key) && /^-\s*/.test(line.trimStart())) {
      current.continuation.push(line.trim())
      return
    }

    if (line.trimStart().startsWith('#')) return
    if (!current) throw new SkillParseError(MSG.indentedWithoutKey(index + 1))
    current.continuation.push(line.trim())
  })

  const values = new Map<string, string>()
  for (const [key, field] of fields) values.set(key, resolveValue(key, field))
  return values
}

function resolveValue(key: string, field: Field): string {
  const { inline, continuation } = field
  const lines = continuation.slice()
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  const leadingBlank = lines.length > 0 && lines[0] === ''

  const block = BLOCK_INDICATOR_PATTERN.exec(inline)
  if (block) {
    if (lines.length === 0) return ''
    return block[1] === '|' ? lines.join('\n') : foldLines(lines)
  }

  if (key === 'allowed-tools') return resolveListValue(field, key, ',')
  if (key === 'auto-load') return resolveListValue(field, key, '\n')

  if (inline.startsWith('>') || inline.startsWith('|')) {
    throw new SkillParseError(MSG.blockIndicatorUnsupported(key))
  }

  if (inline === '') {
    if (lines.length === 0) return ''
    if (leadingBlank) throw new SkillParseError(MSG.invalidIndent(key))
    if (lines.some(line => KEY_LINE_PATTERN.test(line) || /^-\s|^-$/.test(line) || /^[\[{]/.test(line))) {
      throw new SkillParseError(MSG.nestedYamlUnsupported(key))
    }
    return foldLines(lines)
  }

  if (inline.startsWith('"') || inline.startsWith("'")) {
    if (lines.length > 0) throw new SkillParseError(MSG.quotedStringMultiline(key))
    return unquote(inline, key)
  }

  if (lines.length > 0) {
    return foldLines([stripComment(inline), ...lines])
  }
  return stripComment(inline)
}

/** Join list items with `separator`; a bracket list keeps its comma-separated text. */
function resolveListValue(field: Field, key: string, separator: string): string {
  const { inline, continuation } = field
  const value = stripComment(inline)
  if (value.startsWith('[')) {
    if (!value.endsWith(']')) {
      throw new SkillParseError(MSG.listMissingBracket(key))
    }
    return value.slice(1, -1)
  }
  const items = continuation.map(line => stripComment(line.replace(/^-\s*/, '')))
  return [value, ...items].filter(item => item !== '').join(separator)
}

/** Keywords may be phrases, so split on commas and list items only, never on spaces. */
function parseAutoLoad(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined
  const items = value
    .split(/[,\n]/)
    .map(item => item.trim().replace(/^["']|["']$/g, '').trim().normalize('NFC').toLowerCase())
    .filter(item => item !== '')
  return [...new Set(items)]
}

function parseAllowedTools(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined
  const items = value
    .split(/[,\s]+/)
    .map(item => item.trim().replace(/^["']|["']$/g, ''))
    .filter(item => item !== '')
  return [...new Set(items)]
}

function foldLines(lines: string[]): string {
  const paragraphs: string[] = []
  let current: string[] = []
  for (const line of lines) {
    if (line === '') {
      if (current.length > 0) paragraphs.push(current.join(' '))
      current = []
    } else {
      current.push(line.trim())
    }
  }
  if (current.length > 0) paragraphs.push(current.join(' '))
  return paragraphs.join('\n')
}

function stripComment(value: string): string {
  const trimmed = value.trim()
  if (trimmed.startsWith('#')) return ''
  const comment = trimmed.search(/\s#/)
  return (comment === -1 ? trimmed : trimmed.slice(0, comment)).trim()
}

function unquote(value: string, key: string): string {
  const quote = value[0]
  let end = -1
  for (let index = 1; index < value.length; index++) {
    const char = value[index]
    if (quote === '"' && char === '\\') {
      index += 1
      continue
    }
    if (char !== quote) continue
    if (quote === "'" && value[index + 1] === "'") {
      index += 1
      continue
    }
    end = index
    break
  }

  if (end === -1) throw new SkillParseError(MSG.unclosedQuote(key))
  const rest = value.slice(end + 1).trim()
  if (rest !== '' && !rest.startsWith('#')) {
    throw new SkillParseError(MSG.contentAfterQuote(key))
  }

  const inner = value.slice(1, end)
  if (quote === "'") return inner.replaceAll("''", "'")
  return inner.replace(/\\(["\\nt])/g, (_, escaped: string) => {
    if (escaped === 'n') return '\n'
    if (escaped === 't') return '\t'
    return escaped
  })
}

function requiredString(fields: Map<string, string>, key: string): string {
  const value = fields.get(key)
  if (value === undefined) throw new SkillParseError(MSG.required(key))
  const trimmed = value.trim()
  if (trimmed === '') throw new SkillParseError(MSG.mustNotBeEmpty(key))
  return trimmed
}

function requiredOrFallback(
  fields: Map<string, string>,
  key: string,
  fallback: string | undefined,
): string {
  if (fields.has(key)) return requiredString(fields, key)
  const trimmed = fallback?.trim()
  if (!trimmed) throw new SkillParseError(MSG.required(key))
  return trimmed
}

function optionalString(fields: Map<string, string>, key: string): string | undefined {
  const value = fields.get(key)
  if (value === undefined) return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

function optionalBoolean(fields: Map<string, string>, key: string): boolean | undefined {
  const value = fields.get(key)
  if (value === undefined) return undefined
  const normalized = value.trim().toLowerCase()
  if (normalized === 'true') return true
  if (normalized === 'false') return false
  throw new SkillParseError(MSG.mustBeBoolean(key))
}
