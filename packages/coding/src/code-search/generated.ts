/**
 * Generated, minified and vendored sources are never indexed: their symbols are
 * noise for retrieval and waste request tokens. Patterns use ripgrep glob syntax,
 * so a bare name matches a path segment at any depth.
 */
export const GENERATED_FILE_GLOBS = ['*.min.js', '*.min.mjs', '*.min.css', '*.bundle.js', '*.map'] as const
export const VENDORED_DIRECTORIES = ['vendor', 'vendors', 'third_party', '_site'] as const
export const GENERATED_IGNORES: readonly string[] = [...GENERATED_FILE_GLOBS, ...VENDORED_DIRECTORIES]

const MAX_LINE_LENGTH = 1000
const MAX_AVERAGE_LINE_LENGTH = 300

/** Cheap minification check on content already read for indexing. */
export function looksMinified(source: string): boolean {
  let lines = 0, start = 0
  for (;;) {
    const end = source.indexOf('\n', start)
    const length = (end === -1 ? source.length : end) - start
    if (length > MAX_LINE_LENGTH) return true
    lines++
    if (end === -1) break
    start = end + 1
  }
  return source.length / lines > MAX_AVERAGE_LINE_LENGTH
}
