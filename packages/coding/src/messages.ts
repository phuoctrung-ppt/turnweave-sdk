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

  editDescription: 'Replace text in an existing file of the workspace. Read the file first. The user may have to approve the change.',
  editPath: 'File to change, relative to the workspace root',
  oldText: 'The text to replace, exactly as in the file and without the line numbers of read_file. Take enough lines that it occurs once.',
  newText: 'The text that takes its place. Empty deletes the old text.',
  replaceAll: 'Replace every occurrence instead of exactly one. Default false',
  expected: 'The sha256 that read_file, or your last change of this file, gave for the whole file',
  writeDescription: 'Create a file in the workspace, with its directories, or replace the whole content of one. To change a part of a file use edit_file. The user may have to approve the change.',
  writePath: 'File to write, relative to the workspace root',
  content: 'The whole new content of the file',
  expectedToReplace: 'Only to replace an existing file: the sha256 that read_file, or your last change of this file, gave for it',

  changedSince: (path: string) => `${path} is not as you last saw it: the sha256 does not match. Nothing was written. Read the file again, then repeat the change on what it says now.`,
  exists: (path: string) => `${path} already exists. Nothing was written. Read it first, then use edit_file, or pass its sha256 as expected_sha256 to replace it.`,
  gone: (path: string) => `${path} does not exist, so there is nothing to replace. Leave out expected_sha256 to create it.`,
  notFound: (path: string) => `old_text does not occur in ${path}. Nothing was written. Copy it exactly, with its indentation and without line numbers.`,
  ambiguous: (path: string, n: number) => `old_text occurs ${n} times in ${path}. Nothing was written. Take more lines around it, or set replace_all.`,
  noChange: (path: string) => `The change would leave ${path} as it is. Nothing was written.`,
  notUtf8: (path: string) => `${path} is not UTF-8 text and cannot be changed without damage`,
  readOnly: (path: string) => `${path} is write-protected`,
  notWritten: (path: string) => `${path} could not be written. It is unchanged.`,
  resultTooLarge: (path: string) => `${path} would become too large. Nothing was written.`,
  written: (path: string, created: boolean, added: number, removed: number, sha256: string) =>
    `${created ? 'Created' : 'Changed'} ${path} (+${added} -${removed} lines). Its sha256 is now ${sha256}`,
  refused: 'The user did not approve this change, and nothing was written. Do not try it again in another way. Ask what they want instead.',
  commandDescription: 'Run a shell command in the workspace, for example npm test, and get its output and exit code. It has no input and no terminal. Processes that it leaves in the background are stopped when it ends. To read, search or change files use the other tools. The user may have to approve the command.',
  command: 'Command for /bin/sh, for example: npm run build. Do not pipe a check into head, tail or grep, which hides its exit code: long output is shortened anyway.',
  cwd: 'Directory to start in, relative to the workspace root. Default: the root',
  timeoutSeconds: (fallback: number, max: number) => `Stop the command after this many seconds. Default ${fallback}, at most ${max}`,
  notRun: (reason: string) => `Not run: ${reason}`,
  commandNul: 'The command holds a NUL character. Nothing was run.',
  commandTimedOut: (seconds: number) => `Stopped, because it did not finish within ${seconds} seconds. What it did until then remains.`,
  commandKilled: 'Ended by a signal',
  exitCode: (code: number) => `Exit code ${code}`,
  noOutput: '(no output)',
  commandRefused: 'The user did not approve this command, and it was not run. Do not try it again in another way. Ask what they want instead.',
  needsUser: 'It changes something, and there is no rule that allows it here.',
} as const

/** Why a command does not simply run. They end the sentence "Not run: ". */
export const GUARD = {
  secrets: 'the command names a file that usually holds secrets, such as .env. Do not get at its content in another way. Code and tests must not need the real values: use mocks, or set harmless values in the test itself.',
  environment: 'the command lists environment variables, which may hold secrets. Tests must not need the real values: use mocks, or set harmless values in the test itself.',
  root: 'the command asks for the rights of root or of another user. Tell the user which command they have to run themselves, and why.',
  remove: 'the command deletes files that cannot be made again. Name single files, or ask the user.',
  git: 'the command can throw away work or history in git',
  publish: 'the command publishes something to others',
  database: 'the command works on a database, or changes or deletes its data',
  remote: 'the command reaches another machine or service and can change something there',
  system: 'the command changes the system, its services or processes',
  outside: 'the command changes something outside the workspace',
  download: 'the command runs code that it downloads',
  unclear: 'what the command would do cannot be checked. Write it more simply, without heredocs, eval or generated commands. Create files with write_file.',
} as const

/** For the host, when it sets the tools up. */
export const CONFIG = {
  noWorkspace: (path: string) => `workspaceRoot is not a directory: ${path}`,
  noShell: 'commandTools needs /bin/sh and does not work on Windows',
  outputBytes: (least: number) => `maxOutputBytes must be a whole number of at least ${least}`,
} as const
