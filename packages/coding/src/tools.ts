import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import { readFile, readdir, stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { minimatch } from 'minimatch'
import { ConfigError, type ReadTool, type ToolResult } from '@turnweave/gateway'
import { CONFIG, MESSAGES as MSG } from './messages.js'
import { NOTE_BYTES, fitting } from './output.js'
import { ripgrep } from './ripgrep.js'
import { ToolFailure, Workspace } from './workspace.js'

export interface CodingToolsOptions<C> {
  /** The directory that the tools can see, or how to find it for whoever asks. Nothing outside is read, also not through links. */
  workspaceRoot: string | ((context: C) => string | Promise<string>)
  /**
   * Opens files that usually hold secrets, such as .env, private keys and .git. What a tool reads goes to the provider of the model.
   * Default: false.
   */
  allowSecretFiles?: boolean
  /** Longest result. Keep it below `limits.maxToolOutputBytes` of the gateway, which would cut off how to go on. Default: 30000. */
  maxOutputBytes?: number
}

const DEFAULT_LINES = 200
const MAX_LINES = 500
const MAX_LINE_CHARS = 2_000
const MAX_FILE_BYTES = 10 * 1024 * 1024
const MAX_MATCHES = 50
const MAX_COLUMNS = 300
const LEAST_OUTPUT_BYTES = 1_000

/** Tools that read and search a code base: `read_file`, `list_dir`, `search_code` and `glob_files`. They keep nothing between calls. */
export function codingTools<C = unknown>(options: CodingToolsOptions<C>): ReadTool<C>[] {
  const { workspaceRoot, allowSecretFiles = false, maxOutputBytes = 30_000 } = options
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < LEAST_OUTPUT_BYTES) throw new ConfigError(CONFIG.outputBytes(LEAST_OUTPUT_BYTES))
  let rootOf = workspaceRoot
  if (typeof workspaceRoot === 'string') {
    // Later the process may work in another directory.
    const root = resolve(workspaceRoot)
    if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) throw new ConfigError(CONFIG.noWorkspace(root))
    rootOf = () => root
  }

  const tool = (name: string, description: string, properties: Record<string, object>, required: string[],
    run: (input: Record<string, any>, workspace: Workspace, signal: AbortSignal) => Promise<ToolResult>): ReadTool<C> => ({
    name, description, effect: 'read',
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
    async execute(input, context, signal) {
      const workspace = await Workspace.open(await (rootOf as (context: C) => string | Promise<string>)(context), allowSecretFiles)
      try { return await run(input, workspace, signal) } catch (error) {
        // Anything else is for the host, since it may tell how the machine is set up.
        if (error instanceof ToolFailure) return { content: error.message, isError: true }
        throw error
      }
    },
  })

  return [
    tool('read_file', MSG.readDescription, {
      path: { type: 'string', minLength: 1, description: MSG.readPath },
      offset: { type: 'integer', minimum: 1, description: MSG.offset },
      limit: { type: 'integer', minimum: 1, maximum: MAX_LINES, description: MSG.limit(DEFAULT_LINES, MAX_LINES) },
    }, ['path'], async ({ path: asked, offset = 1, limit = DEFAULT_LINES }, workspace) => {
      const { full, path } = await workspace.locate(asked)
      const info = await stat(full)
      if (!info.isFile()) throw new ToolFailure(MSG.notAFile(asked))
      if (info.size > MAX_FILE_BYTES) throw new ToolFailure(MSG.tooLarge(path, Math.round(info.size / 1024 / 1024)))
      const bytes = await readFile(full).catch(() => { throw new ToolFailure(MSG.unreadable(path)) })
      if (bytes.subarray(0, 8_000).includes(0)) throw new ToolFailure(MSG.binary(path))

      const lines = bytes.toString('utf8').split('\n')
      if (offset > lines.length) throw new ToolFailure(MSG.offsetBeyond(path, lines.length))
      const header = (end: number) => MSG.header(path, offset, end, lines.length, sha256)
      const sha256 = createHash('sha256').update(bytes).digest('hex')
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
