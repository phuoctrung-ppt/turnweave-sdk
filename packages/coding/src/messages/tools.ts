/**
 * User-facing tool messages and tool-schema descriptions.
 *
 * Tool descriptions are model-facing, so they live here with the runtime
 * messages to keep wording consistent and easy to review.
 */
export const FILE_EDIT_MESSAGES = {
  protectedFileFallback: (path: string) => `"${path}" is a protected file`,
  noSymlinkWrite: (path: string) => `Refusing to write through a symlink: ${path}`,
  fileMissing: (path: string) => `File does not exist: ${path}`,
  fileExistsNeedsHash: (path: string) =>
    `${path} already exists: read it with read_file and pass expected_sha256`,
  fileChangedExpectedHash: (path: string) =>
    `File changed since the expected hash: ${path}. Read it again before editing`,
  parentChanged: (path: string) =>
    `Parent directory of ${path} changed after reading. Read the file again before editing`,
  fileChangedAfterRead: (path: string) =>
    `File changed after reading: ${path}. Read it again before editing`,
  oldTextNotFound: 'Could not find the text to replace',
  oldTextNotUnique:
    'The text appears more than once — provide more context so the replacement location is unambiguous',
  oldStrEmpty: 'old_str must not be empty',
  editsEmpty: 'edits must contain at least one replacement',
  replacementFailed: (index: number, message: string) => `Replacement ${index}: ${message}`,
  writeFailed: (path: string, error: string) => `Could not write ${path}: ${error}`,
  wroteFile: (path: string, hash: string, warning?: string) =>
    `Wrote file: ${path} (sha256 ${hash})${warning ? `\n⚠ ${warning}` : ''}`,
  deletedFile: (path: string) => `Deleted: ${path}`,
  replacedText: (path: string, hash: string) => `Replaced text successfully in ${path} (sha256 ${hash})`,
  appliedEdits: (count: number, path: string, hash: string) => `Applied ${count} replacements in ${path} (sha256 ${hash})`,
  moreEditedLines: (count: number) => `... ${count} more edited lines not shown`,
} as const

export const FILE_EDIT_TOOL_DESCRIPTIONS = {
  writeFile:
    'Write content to a file. Creates the file when missing and overwrites an existing file. Always writes the full file content. To change part of an existing file, use str_replace or apply_patch instead. If the file was read, pass expected_sha256 to avoid overwriting someone else\'s changes.',
  path: 'Path relative to the project root',
  content: 'Full file content to write',
  expectedSha256Write:
    'sha256 of the file from the last read_file or edit result. Required when overwriting a file changed since you last read or wrote it; omit when creating a new file',
  deleteFile: 'Delete a file. Use only when deletion is clearly intended.',
  expectedSha256Required:
    'sha256 of the file when last read (from read_file). Required',
  strReplace:
    'Replace one specific piece of text in a file. Use when only a small part needs to change instead of rewriting the whole file. old_str must be unique in the file.',
  editPath: 'Path of the file to edit',
  oldStr:
    'Text to replace — must match exactly, including whitespace and indentation',
  newStr: 'Replacement text',
  expectedSha256Optional:
    'sha256 of the file from the last read_file or edit result, if available',
  applyPatch:
    'Apply multiple replacements to one file in order, all or nothing. base_sha256 comes from the last read_file or edit result; each old_str must be unique at the time it is applied. Use to edit several places in the same file.',
  baseSha256: 'sha256 of the file from the last read_file or edit result',
  edits: 'List of replacements, applied in order',
  patchOldStr: 'Text to replace; must match exactly and be unique',
  patchNewStr: 'Replacement text',
} as const

export const FILE_READ_MESSAGES = {
  readDescription:
    'Read a range of lines from a project file. offset is the starting line (1-based) and limit is the maximum number of lines (default 200, maximum 500). The result includes the sha256 of the whole file; pass that hash back when editing to detect changes.',
  path: 'Path relative to the project root, for example: src/users/user.service.ts',
  offset: 'Starting line, 1-based. Default 1',
  limit: 'Maximum number of lines to read. Default 200, maximum 500',
  offsetInvalid: 'offset must be an integer >= 1',
  limitInvalid: (max: number) => `limit must be an integer between 1 and ${max}`,
  fileMissing: (path: string) => `File does not exist: ${path}`,
  notAFile: (path: string) => `Not a file: ${path}`,
  fileTooLarge: (megabytes: number) =>
    `File is too large (${megabytes}MB); use search_code to locate the section to read`,
  offsetBeyond: (offset: number, lines: number) =>
    `offset ${offset} exceeds the file line count (${lines})`,
  lineTruncated: (text: string, characters: number) =>
    `${text} …[${characters} characters truncated]`,
  moreLines: (remaining: number, next: number) =>
    `\n... ${remaining} more lines; use offset=${next} to continue`,
  superseded: (path: string, start: number, end: number, callId: string) =>
    `[${path} lines ${start}-${end}: superseded by a later read of the same lines (tool call ${callId}); use that result.]`,
  header: (path: string, start: number, end: number, total: number, hash: string, body: string) =>
    `=== ${path} (lines ${start}-${end} / ${total}, sha256 ${hash}) ===\n${body}`,
  listDescription: 'List files and directories. Use to explore the project structure before reading files.',
  listPath: 'Directory to list, for example: src/modules',
  recursive: 'true to list the whole subtree',
  dirMissing: (path: string) => `Directory does not exist: ${path}`,
  emptyDir: 'Directory is empty',
} as const

/**
 * Inverse of FILE_READ_MESSAGES.header: the range and whole-file hash a read_file
 * result describes. Also accepts the older Vietnamese header kept in saved sessions.
 */
export function parseFileReadHeader(output: string): { path: string; start: number; end: number; total: number; sha256: string } | undefined {
  const match = /^=== (.*) \((?:lines|dòng) (\d+)-(\d+) \/ (\d+), sha256 ([a-f0-9]{64})\) ===(?:\r?\n|$)/.exec(output)
  if (!match) return undefined
  return { path: match[1], start: Number(match[2]), end: Number(match[3]), total: Number(match[4]), sha256: match[5] }
}

/** The new whole-file hash reported by write_file, str_replace and apply_patch. */
export function parseEditResultHash(output: string): string | undefined {
  return /^(?:Wrote file:|Replaced text successfully in|Applied \d+ replacements in) .* \(sha256 ([a-f0-9]{64})\)$/m.exec(output)?.[1]
}

export const FILE_SEARCH_MESSAGES = {
  noMatches: (query: string) =>
    `No matches for "${query}" in file contents. search_code matches literal text inside files only; it does not search file names and does not interpret regex or "|". ` +
    'If this is a file name, use glob_files with a pattern such as "*<name>*"; to inspect the directory layout, use list_dir; or use semantic_search (if available). ' +
    'Do not repeat this query or a near-identical variant while the data is unchanged.',
  cancelled: 'Search was cancelled',
  ripgrepMissing:
    'Could not find the ripgrep binary bundled with the CLI. Reinstall keelson with optionalDependencies to use search_code and glob_files.',
  searchDescription:
    'Search file CONTENTS (case-insensitive, literal string matching). Does NOT search file names: use glob_files for that. Respects ignores and limits results to 50. Use when locating where a function, class or error string appears.',
  query: 'Text to find, for example: UserService, @InjectRepository',
  searchPath: 'Limit the search to this directory; leave empty to search the whole project',
  queryEmpty: 'query must not be empty',
  moreResults: (count: number) => `\n... and ${count} more results`,
  globDescription:
    'Find files by glob pattern, for example "**/*.service.ts". Respects ignores and limits results to 200. Use to find files by name before reading.',
  pattern: 'Glob pattern, for example: **/*.test.ts',
  globPath: 'Root directory to search; defaults to the project root',
  patternEmpty: 'pattern must not be empty',
  noFilesMatch: (pattern: string) => `No files match "${pattern}"`,
  moreFiles: (count: number) => `\n... and ${count} more files`,
} as const

export const SHELL_MESSAGES = {
  description:
    'Run a shell command in the project, for example npm run build, npm test, git status. Requires user approval. Returns stdout/stderr and the exit code; commands that exceed the timeout are stopped and reported as timeout. Long output keeps the start and the end (where test and compiler summaries are) and drops the middle. Do not pipe checks into tail, head or grep: the pipe replaces the exit code, so a failing check looks successful and does not count as check evidence.',
  command: 'Command to run, for example: npm run build',
  cwd: 'Working directory; defaults to the project root',
  timeoutDescription: (defaultMs: number, maxMs: number) =>
    `Maximum duration in ms; default ${defaultMs}, maximum ${maxMs}`,
  commandEmpty: 'command must not be empty',
  timeoutInvalid: (maxMs: number) => `timeout_ms must be between 1 and ${maxMs}`,
  blockedFallback: 'Command blocked',
  spawnFailed: (message: string) => `Could not run command: ${message}`,
  cancelled: (output: string) =>
    `Command was cancelled and the process was stopped.\n${output}`,
  timeout: (output: string) =>
    `Command exceeded the allowed time and was stopped; it must not be treated as successful.\n${output}`,
  exitedWith: (how: string, output: string) => `Command ended with ${how}\n${output}`,
  exitCode: (code: number) => `exit code ${code}`,
  signal: (signal: string) => `signal ${signal}`,
  noOutput: '(no output)',
  omitted: (omitted: number, kept: number) =>
    `\n[${omitted} bytes omitted from the middle; kept the start and the end of this stream, ${kept} bytes in all]`,
} as const

export const DISPATCHER_MESSAGES = {
  aborted: 'Task was cancelled before the tool executed',
  unknownTool: (name: string) => `Tool not found: ${name}`,
  approvalDenied: (name: string) => `User denied execution of tool ${name}`,
} as const

export const LSP_TOOL_MESSAGES = {
  outsideWorkspace: 'Path is outside the workspace',
  notConfigured: 'LSP is not configured (disabled or missing a server)',
  notConfiguredShort: 'LSP is not configured',
  definitionDescription: 'Go to the definition of the symbol at a position in a file.',
  referencesDescription: 'Find references to the symbol at a position.',
  hoverDescription: 'Get hover/type information at a position.',
  diagnosticsDescription: 'Get compiler/linter diagnostics for a file. Pass path: without it, every configured language server may start and only files the session already opened are covered, not the whole workspace. Results carry freshness (fresh, observed, stale, unavailable); only fresh proves the current file state.',
} as const

export const TOOL_SCHEMA_MESSAGES = {
  unsupportedKeyword: (path: string, key: string) =>
    `Schema at ${path} uses an unsupported keyword: "${key}"`,
  expectedType: (path: string, type: string) => `${path}: expected type ${type}`,
  notAllowed: (path: string) => `${path}: value is not in the allowed set`,
  required: (path: string, key: string) => `${path}.${key}: required`,
  unexpected: (path: string, key: string) => `${path}.${key}: not declared in schema`,
} as const

export const TOOL_REGISTRY_MESSAGES = {
  duplicate: (name: string) => `Tool already registered: ${name}`,
} as const
