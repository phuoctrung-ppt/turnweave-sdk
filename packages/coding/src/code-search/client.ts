import { fork } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import type { CodeSearchConfig, IndexStatus, SearchOptions, SearchResult } from './types.js'
import { workerEnv } from './worker-env.js'

export type SearchWorkerRequest =
  | { operation: 'build'; config: CodeSearchConfig; embeddings?: boolean; force?: boolean }
  | { operation: 'status'; config: CodeSearchConfig }
  | { operation: 'search'; config: CodeSearchConfig; options: SearchOptions }
export type SearchWorkerResponse = { ok: true; result: IndexStatus | SearchResult } | { ok: false; message: string }

/** A short-lived process owns parser, filesystem scan and native vector DB work. */
export function runSearchWorker(request: SearchWorkerRequest & { operation: 'search' }, signal: AbortSignal): Promise<SearchResult>
export function runSearchWorker(request: SearchWorkerRequest & { operation: 'status' | 'build' }, signal: AbortSignal): Promise<IndexStatus>
export function runSearchWorker(request: SearchWorkerRequest, signal: AbortSignal): Promise<IndexStatus | SearchResult> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const development = import.meta.url.endsWith('.ts')
    const child = fork(fileURLToPath(new URL(development ? './worker.ts' : './worker.js', import.meta.url)), {
      execArgv: development ? ['--import', import.meta.resolve('tsx')] : [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env: workerEnv(),
    })
    const deadline = AbortSignal.timeout(request.operation === 'build' ? 10 * 60 * 1000 : 30 * 1000)
    const scope = AbortSignal.any([signal, deadline])
    let response: SearchWorkerResponse | undefined, failure: Error | undefined
    let killTimer: ReturnType<typeof setTimeout> | undefined
    const abort = () => {
      failure = new Error(signal.aborted ? 'Code search cancelled' : 'Code search timed out')
      if (child.connected) child.send({ type: 'cancel' }, () => undefined)
      // A build may be inside its short publish section; give it time to release the lock cleanly.
      killTimer ??= setTimeout(() => { child.kill('SIGKILL') }, request.operation === 'build' ? 5000 : 500)
    }
    scope.addEventListener('abort', abort, { once: true })
    if (scope.aborted) abort()
    child.on('message', message => { response = message as SearchWorkerResponse })
    child.on('error', error => { failure = error })
    child.once('exit', () => {
      scope.removeEventListener('abort', abort)
      if (killTimer) clearTimeout(killTimer)
      // A result that arrived before a late cancel is real: the index may already be published.
      if (response?.ok) resolve(response.result)
      else if (failure) reject(failure)
      else reject(new Error(response && !response.ok ? response.message : 'Code search worker exited without a result'))
    })
    child.send({ type: 'run', request }, error => { if (error) { failure = error; child.kill() } })
  })
}
