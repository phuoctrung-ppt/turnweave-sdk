import { codeSearchConfig } from '@turnweave/coding'
import { runSearchWorker } from '@turnweave/coding'
import type { IndexStatus, SearchOptions } from '@turnweave/coding'
import { formatSearchResult } from '@turnweave/coding'

export interface CodeIndexOutput {
  write: (text: string) => void
  writeError: (text: string) => void
}

export interface CodeIndexOptions {
  embeddings?: boolean
  force?: boolean
  json?: boolean
  search?: SearchOptions
}

/** Exit status of a process ended by SIGINT, which shells and scripts expect after Ctrl+C. */
export const EXIT_CANCELLED = 130

/** Parse a user-supplied result limit; undefined when it is not an integer from 1 to 20. */
export function parseSearchLimit(value: string | number): number | undefined {
  const limit = typeof value === 'number' ? value : /^\s*\d+\s*$/.test(value) ? Number(value) : NaN
  return Number.isInteger(limit) && limit >= 1 && limit <= 20 ? limit : undefined
}

export async function runCodeIndex(operation: 'build' | 'status' | 'search', options: CodeIndexOptions, output: CodeIndexOutput,
  runWorker: typeof runSearchWorker = runSearchWorker): Promise<number> {
  const controller = new AbortController()
  const abort = () => controller.abort()
  process.once('SIGINT', abort); process.once('SIGTERM', abort)
  const fail = (message: string) => output.writeError(options.json ? JSON.stringify({ error: message }) : `Code index: ${message}`)
  try {
    const config = codeSearchConfig(), signal = controller.signal
    if (operation === 'search') {
      if (!options.search?.query.trim()) throw new Error('A search query is required')
      // Validate before IPC: JSON serialization turns NaN into null, which the worker would read as "default".
      if (options.search.limit !== undefined && parseSearchLimit(options.search.limit) === undefined) throw new Error('limit must be an integer from 1 to 20')
      const result = await runWorker({ operation, config, options: options.search }, signal)
      output.write(options.json ? JSON.stringify(result) : formatSearchResult(result))
    } else {
      const result = operation === 'build'
        ? await runWorker({ operation, config, embeddings: options.embeddings, force: options.force }, signal)
        : await runWorker({ operation, config }, signal)
      output.write(options.json ? JSON.stringify(result) : formatStatus(result))
    }
    return 0
  } catch (error) {
    fail((error as Error).message)
    return controller.signal.aborted ? EXIT_CANCELLED : 1
  } finally { process.removeListener('SIGINT', abort); process.removeListener('SIGTERM', abort) }
}

function formatStatus(status: IndexStatus): string {
  return [status.indexed ? `Code index: ${status.files} files / ${status.symbols} symbols · ${status.embedding ? `hybrid (${status.embedding.identity.model}, ${status.embedding.dimensions} dimensions)` : 'lexical'}` : 'No saved code index.',
    `Workspace: ${status.workspaceRoot}`, ...(status.generation ? [`Generation: ${status.generation}`] : []),
    ...(status.skipped ? [`Skipped: ${status.skipped} files`] : []), ...status.warnings.map(warning => `Notice: ${warning}`),
  ].join('\n')
}
