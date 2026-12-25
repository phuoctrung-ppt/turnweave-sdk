const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

/** Texts that the model reads. */
export const MESSAGES = {
  outside: (path: string) => `${path} is outside the workspace. Use a path relative to its root.`,
  missing: (path: string) => `${path} does not exist. Find the right path with glob_files or list_dir.`,
  protectedFile: (path: string) => `${path} is protected, because such files hold secrets. Do not try to get at its content another way.`,
  unreadable: (path: string) => `${path} cannot be read`,

  readDescription: 'Read lines of a text file in the workspace. Returns them numbered, with the sha256 of the whole file.',
  readPath: 'Path relative to the workspace root, for example src/index.ts',
  offset: 'First line to read, counted from 1. Default 1',
  limit: (fallback: number, max: number) => `How many lines to read. Default ${fallback}, at most ${max}`,
  notAFile: (path: string) => `${path} is not a file. Use list_dir for a directory.`,
  binary: (path: string) => `${path} is a binary file and has no lines to read`,
  tooLarge: (path: string, megabytes: number) => `${path} is too large to read (${megabytes} MB). Find the part you need with search_code.`,
  offsetBeyond: (path: string, total: number) => `${path} has only ${count(total, 'line')}`,
  lineCut: (characters: number) => ` [${characters} characters cut]`,
  header: (path: string, start: number, end: number, total: number, sha256: string) => `=== ${path} (lines ${start}-${end} / ${total}, sha256 ${sha256}) ===`,
  moreLines: (left: number, next: number) => `... ${count(left, 'more line')}; use offset=${next} to continue`,

  listDescription: 'List one directory of the workspace. Directories end with /, links with @. For all files below a directory use glob_files with the pattern **.',
  listPath: 'Directory relative to the workspace root. Default: the root',
  notADirectory: (path: string) => `${path} is not a directory`,
  emptyDirectory: 'The directory is empty',
  hidden: (n: number) => `(${count(n, 'protected entry', 'protected entries')} not shown)`,
  moreEntries: (left: number) => `... and ${count(left, 'more entry', 'more entries')}`,

  searchDescription: 'Find text in the files of the workspace. The query is literal text, not a pattern, and case does not matter. Files that .gitignore names are left out. To find files by name use glob_files.',
  query: 'Text to find, for example createServer(',
  searchPath: 'Directory or file to search. Default: the whole workspace',
  noMatches: (query: string) => `No matches for "${query}". The query is taken as literal text and does not match file names. Try a shorter query, or glob_files for a file name.`,
  moreMatches: (left: string) => `... and ${left} more matches. Narrow the query or the path to see them.`,

  globDescription: 'Find files of the workspace by name, for example *.test.ts or src/**/*.py. A pattern without / matches at any depth. Files that .gitignore names are left out.',
  pattern: 'Glob pattern, for example **/*.md',
  globPath: 'Directory to look in. Default: the whole workspace',
  noFiles: (pattern: string) => `No files match "${pattern}"`,
  moreFiles: (left: string) => `... and ${left} more files. Narrow the pattern or the path to see them.`,
  searchFailed: 'The search failed',
} as const

/** For the host, when it sets the tools up. */
export const CONFIG = {
  noWorkspace: (path: string) => `workspaceRoot is not a directory: ${path}`,
  outputBytes: (least: number) => `maxOutputBytes must be a whole number of at least ${least}`,
} as const
