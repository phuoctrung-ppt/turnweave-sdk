import { createHash } from 'crypto'
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'fs'
import { extname, relative, resolve } from 'path'
import { settings } from '../config/settings.js'
import { FILE_READ_MESSAGES as MSG } from '../messages/tools.js'
import { readImageInfo } from '../images/format.js'
import { viewImages } from './view-image.js'
import type { ToolContext, ToolDefinition, ToolExecution } from './registry.js'

const DEFAULT_LIMIT = 200
const MAX_LIMIT = 500
export const MAX_READ_BYTES = 10 * 1024 * 1024
const MAX_LINE_CHARS = 2000
const MAX_LIST_DEPTH = 5

interface ReadFileInput {
  path: string
  offset?: number
  limit?: number
}

interface ListDirInput {
  path: string
  recursive?: boolean
}

export function sha256(content: string): string {
  return createHash('sha256').update(content, 'utf-8').digest('hex')
}

type Failure = Extract<ToolExecution, { ok: false }>

export function invalidInput(message: string): Failure {
  return { ok: false, error: { code: 'invalid_input', message } }
}

export function failure(message: string): Failure {
  return { ok: false, error: { code: 'execution_failed', message } }
}

const readFileTool: ToolDefinition = {
  name: 'read_file',
  description: MSG.readDescription,
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: MSG.path },
      offset: { type: 'integer', description: MSG.offset },
      limit: { type: 'integer', description: MSG.limit },
    },
    required: ['path'],
    additionalProperties: false,
  },
  effect: 'read',
  paths: input => [(input as ReadFileInput).path],
  async execute(input, context: ToolContext): Promise<ToolExecution> {
    const { path, offset = 1, limit = DEFAULT_LIMIT } = input as ReadFileInput

    if (!Number.isInteger(offset) || offset < 1) {
      return invalidInput(MSG.offsetInvalid)
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      return invalidInput(MSG.limitInvalid(MAX_LIMIT))
    }

    const fullPath = resolve(context.policy.workspaceRoot, path)
    if (!existsSync(fullPath)) return failure(MSG.fileMissing(path))

    const stat = statSync(fullPath)
    if (!stat.isFile()) return failure(MSG.notAFile(path))
    if (stat.size > MAX_READ_BYTES) {
      return failure(MSG.fileTooLarge(Math.round(stat.size / 1024 / 1024)))
    }

    const bytes = readFileSync(fullPath)
    if (readImageInfo(bytes)) return viewImages([path], context)
    const content = bytes.toString('utf-8')
    const lines = content.split('\n')
    const start = offset - 1
    if (start >= lines.length) {
      return invalidInput(MSG.offsetBeyond(offset, lines.length))
    }

    const slice = lines.slice(start, start + limit)
    const end = start + slice.length
    const numbered = slice
      .map((line, i) => {
        const shown = line.length > MAX_LINE_CHARS
          ? MSG.lineTruncated(line.slice(0, MAX_LINE_CHARS), line.length - MAX_LINE_CHARS)
          : line
        return `${start + i + 1}\t${shown}`
      })
      .join('\n')
    const more = end < lines.length
      ? MSG.moreLines(lines.length - end, end + 1)
      : ''

    const hash = sha256(content)
    context.knownHashes?.set(fullPath, hash)
    return {
      ok: true,
      output: MSG.header(path, start + 1, end, lines.length, hash, `${numbered}${more}`),
    }
  },
}

const listDirTool: ToolDefinition = {
  name: 'list_dir',
  description: MSG.listDescription,
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: MSG.listPath },
      recursive: { type: 'boolean', description: MSG.recursive },
    },
    required: ['path'],
    additionalProperties: false,
  },
  effect: 'read',
  paths: input => [(input as ListDirInput).path],
  async execute(input, context: ToolContext): Promise<ToolExecution> {
    const { path, recursive = false } = input as ListDirInput
    const root = context.policy.workspaceRoot
    const fullPath = resolve(root, path)

    if (!existsSync(fullPath)) return failure(MSG.dirMissing(path))

    const entries: string[] = []

    function walk(dir: string, depth: number): void {
      if (depth > MAX_LIST_DEPTH) return

      for (const entry of readdirSync(dir)) {
        const fullEntry = resolve(dir, entry)
        const relEntry = relative(root, fullEntry)
        const stat = lstatSync(fullEntry)

        if (settings.project.ignore.some(ig => relEntry.includes(ig))) continue
        // Do not follow symlinks, so listing never escapes the workspace.
        if (stat.isSymbolicLink()) continue

        if (stat.isDirectory()) {
          entries.push(`📁 ${relEntry}/`)
          if (recursive) walk(fullEntry, depth + 1)
        } else if (settings.project.extensions.includes(extname(entry) as typeof settings.project.extensions[number])) {
          entries.push(`   ${relEntry}`)
        }
      }
    }

    walk(fullPath, 0)
    return { ok: true, output: entries.join('\n') || MSG.emptyDir }
  },
}

export const fileReadTools: ToolDefinition[] = [readFileTool, listDirTool]
