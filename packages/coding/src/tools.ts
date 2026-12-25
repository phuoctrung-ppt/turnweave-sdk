import { readdir, stat } from 'node:fs/promises'
import { minimatch } from 'minimatch'
import { ConfigError, type ReadTool } from '@turnweave/gateway'
import { hash, openWorkspace, readText, toolMaker } from './define.js'
import type { WorkspaceOptions } from './options.js'
import { CONFIG, MESSAGES as MSG } from './messages.js'
import { NOTE_BYTES, fitting } from './output.js'
import { ripgrep } from './ripgrep.js'
import { ToolFailure } from './workspace.js'

export interface CodingToolsOptions<C> extends WorkspaceOptions<C> {
  /** Longest result. Keep it below `limits.maxToolOutputBytes` of the gateway, which would cut off how to go on. Default: 30000. */
  maxOutputBytes?: number
}

const DEFAULT_LINES = 200
const MAX_LINES = 500
const MAX_LINE_CHARS = 2_000
const MAX_MATCHES = 50
const MAX_COLUMNS = 300
const LEAST_OUTPUT_BYTES = 1_000

/** Tools that read and search a code base: `read_file`, `list_dir`, `search_code` and `glob_files`. They keep nothing between calls. */
export function codingTools<C = unknown>(options: CodingToolsOptions<C>): ReadTool<C>[] {
  const { workspaceRoot, allowSecretFiles = false, maxOutputBytes = 30_000 } = options
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < LEAST_OUTPUT_BYTES) throw new ConfigError(CONFIG.outputBytes(LEAST_OUTPUT_BYTES))
  const tool = toolMaker<C, 'read'>('read', openWorkspace({ workspaceRoot, allowSecretFiles }))

  return [
    tool('read_file', MSG.readDescription, {
      path: { type: 'string', minLength: 1, description: MSG.readPath },
      offset: { type: 'integer', minimum: 1, description: MSG.offset },
      limit: { type: 'integer', minimum: 1, maximum: MAX_LINES, description: MSG.limit(DEFAULT_LINES, MAX_LINES) },
    }, ['path'], async ({ path: asked, offset = 1, limit = DEFAULT_LINES }, workspace) => {
      const { full, path } = await workspace.locate(asked)
      const bytes = await readText(full, path)
      const lines = bytes.toString('utf8').split('\n')
      if (offset > lines.length) throw new ToolFailure(MSG.offsetBeyond(path, lines.length))
      const header = (end: number) => MSG.header(path, offset, end, lines.length, sha256)
      const sha256 = hash(bytes)
      const room = maxOutputBytes - Buffer.byteLength(header(lines.length))
      // A single line must always fit, or reading could never get past it. A character takes at most three bytes in UTF-8 per unit.
      const lineChars = Math.min(MAX_LINE_CHARS, Math.max(1, Math.floor((room - 2 * NOTE_BYTES) / 3)))
      const numbered = lines.slice(offset - 1, offset - 1 + limit).map((line, index) =>
        `${offset + index}\t${line.length > lineChars ? line.slice(0, lineChars) + MSG.lineCut(line.length - lineChars) : line}`)
      const shown = fitting(numbered, room)
      const end = offset + shown.length - 1
      const more = end < lines.length ? [MSG.moreLines(lines.length - end, end + 1)] : []
      return { content: [header(end), ...shown, ...more].join('\n'), data: { path, start: offset, end, total: lines.length, sha256 } }
    }),

    tool('list_dir', MSG.listDescription, {
      path: { type: 'string', description: MSG.listPath },
    }, [], async ({ path: asked = '.' }, workspace) => {
      const { full, path } = await workspace.locate(asked)
      if (!(await stat(full)).isDirectory()) throw new ToolFailure(MSG.notADirectory(asked))
      const all = await readdir(full, { withFileTypes: true }).catch(() => { throw new ToolFailure(MSG.unreadable(asked)) })
      const open = all.filter(({ name }) => !workspace.hides(path ? `${path}/${name}` : name))
      const names = open
        .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || compare(a.name, b.name))
        .map(entry => entry.name + (entry.isDirectory() ? '/' : entry.isSymbolicLink() ? '@' : ''))
      const shown = fitting(names, maxOutputBytes)
      const notes = [
        ...(names.length > shown.length ? [MSG.moreEntries(names.length - shown.length)] : []),
        ...(all.length > open.length ? [MSG.hidden(all.length - open.length)] : []),
      ]
      return { content: [...shown, ...notes].join('\n') || MSG.emptyDirectory, data: { path: path || '.', entries: names.length } }
    }),

    tool('search_code', MSG.searchDescription, {
      query: { type: 'string', pattern: '\\S', description: MSG.query },
      path: { type: 'string', description: MSG.searchPath },
    }, ['query'], async ({ query, path: asked = '.' }, workspace, signal) => {
      const target = await workspace.locate(asked)
      const { lines, complete } = await ripgrep([
        // A NUL ends the name of the file, which may itself hold a colon.
        '--line-number', '--with-filename', '--null', '--no-heading', '--fixed-strings', '--ignore-case',
        '--max-columns', String(MAX_COLUMNS), '--max-columns-preview', '-e', query,
      ], target, workspace, signal)
      const matches = lines.flatMap(line => {
        // Without a NUL it is a note about a binary file.
        const [file, text] = line.split('\0', 2)
        return text === undefined || workspace.hides(file) ? [] : [{ file, text }]
      }).sort((a, b) => compare(a.file, b.file))
      const data = { query, matches: matches.length, files: new Set(matches.map(({ file }) => file)).size }
      if (!matches.length) return { content: MSG.noMatches(query), data }
      const shown = fitting(matches.map(({ file, text }) => `${file}:${text.replace(/\r$/, '')}`), maxOutputBytes, MAX_MATCHES)
      return { content: withRest(shown, matches.length, complete, MSG.moreMatches), data }
    }),

    tool('glob_files', MSG.globDescription, {
      pattern: { type: 'string', pattern: '\\S', description: MSG.pattern },
      path: { type: 'string', description: MSG.globPath },
    }, ['pattern'], async ({ pattern, path: asked = '.' }, workspace, signal) => {
      const target = await workspace.locate(asked)
      const { lines, complete } = await ripgrep(['--files'], target, workspace, signal)
      const wanted = pattern.includes('/') || pattern === '**' ? pattern.replace(/^\.?\//, '') : `**/${pattern}`
      const below = target.path ? `${target.path}/` : ''
      const matches = (file: string) => minimatch(file, wanted, { dot: true })
      const files = lines.filter(file => !workspace.hides(file) && (matches(file) || (file.startsWith(below) && matches(file.slice(below.length))))).sort(compare)
      const data = { pattern, files: files.length }
      if (!files.length) return { content: MSG.noFiles(pattern), data }
      return { content: withRest(fitting(files, maxOutputBytes, MAX_LINES), files.length, complete, MSG.moreFiles), data }
    }),
  ]
}

function withRest(shown: string[], total: number, complete: boolean, note: (left: string) => string): string {
  const left = total - shown.length
  return [...shown, ...(left || !complete ? [note(complete ? String(left) : `at least ${left}`)] : [])].join('\n')
}

/** The same order on every machine. */
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
