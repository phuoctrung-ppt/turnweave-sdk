import { minimatch } from 'minimatch'
import type { ReadTool } from '@turnweave/gateway'
import { MESSAGES as MSG } from '../messages/tools.ts'
import type { MakeTool } from './define.ts'
import { MAX_LINES, compare, fitting } from './output.ts'
import { ripgrep } from './ripgrep.ts'

const MAX_MATCHES = 50
const MAX_COLUMNS = 300

/** `search_code` and `glob_files`. */
export function fileSearchTools<C>(tool: MakeTool<C, 'read'>, maxOutputBytes: number): ReadTool<C>[] {
  return [
    tool(
      'search_code',
      MSG.searchDescription,
      {
        query: { type: 'string', pattern: '\\S', description: MSG.query },
        path: { type: 'string', description: MSG.searchPath },
      },
      ['query'],
      async ({ query, path: asked = '.' }, workspace, signal) => {
        const target = await workspace.locate(asked)
        const { lines, complete } = await ripgrep(
          [
            // A NUL ends the name of the file, which may itself hold a colon.
            '--line-number',
            '--with-filename',
            '--null',
            '--no-heading',
            '--fixed-strings',
            '--ignore-case',
            '--max-columns',
            String(MAX_COLUMNS),
            '--max-columns-preview',
            '-e',
            query,
          ],
          target,
          workspace,
          signal,
        )
        const matches = lines
          .flatMap(line => {
            // Without a NUL it is a note about a binary file.
            const [file, text] = line.split('\0', 2)
            return text === undefined || workspace.hides(file) ? [] : [{ file, text }]
          })
          .sort((a, b) => compare(a.file, b.file))
        const data = { query, matches: matches.length, files: new Set(matches.map(({ file }) => file)).size }
        if (!matches.length) return { content: MSG.noMatches(query), data }
        const shown = fitting(
          matches.map(({ file, text }) => `${file}:${text.replace(/\r$/, '')}`),
          maxOutputBytes,
          MAX_MATCHES,
        )
        return { content: withRest(shown, matches.length, complete, MSG.moreMatches), data }
      },
    ),

    tool(
      'glob_files',
      MSG.globDescription,
      {
        pattern: { type: 'string', pattern: '\\S', description: MSG.pattern },
        path: { type: 'string', description: MSG.globPath },
      },
      ['pattern'],
      async ({ pattern, path: asked = '.' }, workspace, signal) => {
        const target = await workspace.locate(asked)
        const { lines, complete } = await ripgrep(['--files'], target, workspace, signal)
        const wanted = pattern.includes('/') || pattern === '**' ? pattern.replace(/^\.?\//, '') : `**/${pattern}`
        const below = target.path ? `${target.path}/` : ''
        const matches = (file: string) => minimatch(file, wanted, { dot: true })
        const files = lines
          .filter(file => !workspace.hides(file) && (matches(file) || (file.startsWith(below) && matches(file.slice(below.length)))))
          .sort(compare)
        const data = { pattern, files: files.length }
        if (!files.length) return { content: MSG.noFiles(pattern), data }
        return { content: withRest(fitting(files, maxOutputBytes, MAX_LINES), files.length, complete, MSG.moreFiles), data }
      },
    ),
  ]
}

function withRest(shown: string[], total: number, complete: boolean, note: (left: string) => string): string {
  const left = total - shown.length
  return [...shown, ...(left || !complete ? [note(complete ? String(left) : `at least ${left}`)] : [])].join('\n')
}
