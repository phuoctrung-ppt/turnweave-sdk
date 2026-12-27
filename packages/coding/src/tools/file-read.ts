import { readdir, stat } from 'node:fs/promises'
import type { ReadTool } from '@turnweave/gateway'
import { MESSAGES as MSG } from '../messages/tools.ts'
import { ToolFailure } from '../workspace/workspace-paths.ts'
import { hash, shortHash, readText, type MakeTool } from './define.ts'
import { MAX_LINES, NOTE_BYTES, compare, fitting } from './output.ts'

/** Most source files in one call. A second one for the rest would cost a whole round. */
const DEFAULT_LINES = MAX_LINES
const MAX_LINE_CHARS = 2_000

/** `read_file` and `list_dir`. */
export function fileReadTools<C>(tool: MakeTool<C, 'read'>, maxOutputBytes: number): ReadTool<C>[] {
  return [
    tool(
      'read_file',
      MSG.readDescription,
      {
        path: { type: 'string', minLength: 1, description: MSG.readPath },
        offset: { type: 'integer', minimum: 1, description: MSG.offset },
        limit: { type: 'integer', minimum: 1, maximum: MAX_LINES, description: MSG.limit(DEFAULT_LINES, MAX_LINES) },
      },
      ['path'],
      async ({ path: asked, offset = 1, limit = DEFAULT_LINES }, workspace) => {
        const { full, path } = await workspace.locate(asked)
        const bytes = await readText(full, path)
        const lines = bytes.toString('utf8').split('\n')
        if (offset > lines.length) throw new ToolFailure(MSG.offsetBeyond(path, lines.length))
        const header = (end: number) => MSG.header(path, offset, end, lines.length, shortHash(sha256))
        const sha256 = hash(bytes)
        const room = maxOutputBytes - Buffer.byteLength(header(lines.length))
        // A single line must always fit, or reading could never get past it. A character takes at most three bytes in UTF-8 per unit.
        const lineChars = Math.min(MAX_LINE_CHARS, Math.max(1, Math.floor((room - 2 * NOTE_BYTES) / 3)))
        const numbered = lines
          .slice(offset - 1, offset - 1 + limit)
          .map(
            (line, index) => `${offset + index}\t${line.length > lineChars ? line.slice(0, lineChars) + MSG.lineCut(line.length - lineChars) : line}`,
          )
        const shown = fitting(numbered, room)
        const end = offset + shown.length - 1
        const more = end < lines.length ? [MSG.moreLines(lines.length - end, end + 1)] : []
        return { content: [header(end), ...shown, ...more].join('\n'), data: { path, start: offset, end, total: lines.length, sha256 } }
      },
    ),

    tool(
      'list_dir',
      MSG.listDescription,
      {
        path: { type: 'string', description: MSG.listPath },
      },
      [],
      async ({ path: asked = '.' }, workspace) => {
        const { full, path } = await workspace.locate(asked)
        if (!(await stat(full)).isDirectory()) throw new ToolFailure(MSG.notADirectory(asked))
        const all = await readdir(full, { withFileTypes: true }).catch(() => {
          throw new ToolFailure(MSG.unreadable(asked))
        })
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
      },
    ),
  ]
}
