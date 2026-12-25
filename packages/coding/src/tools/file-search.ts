import { execFile } from 'child_process'
import { existsSync, statSync } from 'fs'
import { extname, resolve } from 'path'
import { minimatch } from 'minimatch'
import { rgPath } from '@vscode/ripgrep'
import { settings } from '../config/settings.js'
import { FILE_SEARCH_MESSAGES as MSG } from '../messages/tools.js'
import { failure, invalidInput } from './file-read.js'
import type { ToolContext, ToolDefinition, ToolExecution } from './registry.js'

const MAX_RESULTS = 50
const MAX_GLOB_RESULTS = 200
const MAX_LINE_COLUMNS = 300
const MAX_RG_BUFFER = 16 * 1024 * 1024

interface SearchCodeInput {
  query: string
  path?: string
}

interface GlobFilesInput {
  pattern: string
  path?: string
}

// rg's glob override can bypass .gitignore, so use rg only to list files
// (which already respects ignores) and filter the pattern with minimatch using dot:true.
function ignoreGlobs(): string[] {
  return settings.project.ignore.flatMap(name => ['--glob', `!${name}`])
}

// rg prefixes matches from the root directory with "./"; strip it for compact, consistent paths.
function relativeLines(stdout: string): string[] {
  return stdout.split('\n').filter(Boolean).map(line => line.replace(/^\.\//, ''))
}

function noSearchMatches(query: string): ToolExecution {
  return { ok: true, output: MSG.noMatches(query) }
}

function runRg(args: string[], context: ToolContext): Promise<ToolExecution & { stdout?: string }> {
  return new Promise(resolvePromise => {
    execFile(rgPath, args, { cwd: context.policy.workspaceRoot, signal: context.signal, maxBuffer: MAX_RG_BUFFER, encoding: 'utf-8' }, (err, stdout, stderr) => {
      if (!err) return resolvePromise({ ok: true, output: '', stdout })

      if (context.signal.aborted) {
        return resolvePromise({ ok: false, error: { code: 'cancelled', message: MSG.cancelled } })
      }
      const code: unknown = (err as { code?: unknown }).code
      if (code === 'ENOENT') {
        return resolvePromise(failure(MSG.ripgrepMissing))
      }
      // rg exits with code 1 when there are no matches; that is not an error.
      if (code === 1) return resolvePromise({ ok: true, output: '', stdout: '' })

      resolvePromise(failure(stderr.trim() || err.message))
    })
  })
}

const searchCodeTool: ToolDefinition = {
  name: 'search_code',
  description: MSG.searchDescription,
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: MSG.query },
      path: { type: 'string', description: MSG.searchPath },
    },
    required: ['query'],
    additionalProperties: false,
  },
  effect: 'read',
  paths: input => [(input as SearchCodeInput).path ?? '.'],
  async execute(input, context: ToolContext): Promise<ToolExecution> {
    const { query, path = '.' } = input as SearchCodeInput
    if (query.trim() === '') return invalidInput(MSG.queryEmpty)
    const target = resolve(context.policy.workspaceRoot, path)
    // Explicit rg file arguments bypass type filtering; exclude unsupported files before reading them.
    if (settings.project.extensions.length === 0 || (existsSync(target) && statSync(target).isFile() && !settings.project.extensions.includes(extname(target)))) {
      return noSearchMatches(query)
    }

    const result = await runRg(
      [
        '--line-number', '--with-filename', '--no-heading', '--color', 'never', '--hidden',
        '--fixed-strings', '--ignore-case',
        '--max-columns', String(MAX_LINE_COLUMNS), '--max-columns-preview',
        '--no-require-git',
        ...settings.project.extensions.flatMap(extension => ['--type-add', `agentsource:*${extension}`]),
        '--type', 'agentsource',
        ...ignoreGlobs(),
        '-e', query, '--', path,
      ],
      context,
    )
    if (!result.ok) return result

    const lines = relativeLines(result.stdout ?? '')
    if (lines.length === 0) return noSearchMatches(query)

    const shown = lines.slice(0, MAX_RESULTS)
    const suffix = lines.length > MAX_RESULTS ? MSG.moreResults(lines.length - MAX_RESULTS) : ''
    return { ok: true, output: shown.join('\n') + suffix }
  },
}

const globFilesTool: ToolDefinition = {
  name: 'glob_files',
  description: MSG.globDescription,
  inputSchema: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: MSG.pattern },
      path: { type: 'string', description: MSG.globPath },
    },
    required: ['pattern'],
    additionalProperties: false,
  },
  effect: 'read',
  paths: input => [(input as GlobFilesInput).path ?? '.'],
  async execute(input, context: ToolContext): Promise<ToolExecution> {
    const { pattern, path = '.' } = input as GlobFilesInput
    if (pattern.trim() === '') return invalidInput(MSG.patternEmpty)

    const result = await runRg(
      ['--files', '--hidden', '--no-require-git', ...ignoreGlobs(), '--', path],
      context,
    )
    if (!result.ok) return result

    // A pattern without "/" matches at any directory depth, as glob users expect.
    const effective = pattern.includes('/') ? pattern : `**/${pattern}`
    const files = relativeLines(result.stdout ?? '').filter(file => minimatch(file, effective, { dot: true }))
    if (files.length === 0) return { ok: true, output: MSG.noFilesMatch(pattern) }

    const shown = files.slice(0, MAX_GLOB_RESULTS)
    const suffix = files.length > MAX_GLOB_RESULTS ? MSG.moreFiles(files.length - MAX_GLOB_RESULTS) : ''
    return { ok: true, output: shown.join('\n') + suffix }
  },
}

export const fileSearchTools: ToolDefinition[] = [searchCodeTool, globFilesTool]
