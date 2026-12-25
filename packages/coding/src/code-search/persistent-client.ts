import { fork, type ChildProcess } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import type { CodeSearchConfig, IndexStatus, SearchOptions, SearchResult } from './types.js'
import { workerEnv } from './worker-env.js'

export type PersistentOperation = { operation: 'build'; embeddings?: boolean } | { operation: 'prepare' } | { operation: 'status' } | { operation: 'search'; options: SearchOptions }
export type PersistentResult = IndexStatus | SearchResult | null
export type PersistentInput = { type: 'run'; id: string; config: CodeSearchConfig; request: PersistentOperation } | { type: 'cancel'; id: string } | { type: 'close' }
export type PersistentOutput = { type: 'result'; id: string; result?: PersistentResult; error?: string } | { type: 'progress'; message: string }

/** Private session-owned process. Model weights stay warm across builds/queries. */
export class PersistentSearchClient {
  private child?: ChildProcess
  private closing = false
  private exit?: Promise<void>
  private readonly pending = new Map<string, { resolve(value: PersistentResult): void; reject(error: Error): void }>()
  constructor(private readonly config: CodeSearchConfig, private readonly progress: (message: string) => void) {}
  private start(): ChildProcess {
    if (this.closing) throw new Error('Code search is closed')
    if (this.child) return this.child
    const source = import.meta.url.endsWith('.ts')
    const child = fork(fileURLToPath(new URL(source ? './persistent-worker.ts' : './persistent-worker.js', import.meta.url)), {
      execArgv: source ? ['--import', import.meta.resolve('tsx')] : [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: workerEnv(),
    })
    this.child = child
    child.on('message', (message: PersistentOutput) => {
      if (message.type === 'progress') { this.progress(message.message); return }
      const pending = this.pending.get(message.id)
      if (!pending) return
      this.pending.delete(message.id)
      if (message.error) pending.reject(new Error(message.error)); else pending.resolve(message.result ?? null)
    })
    child.on('error', () => { for (const pending of this.pending.values()) pending.reject(new Error('Code search worker failed')); this.pending.clear() })
    this.exit = new Promise(resolve => child.once('exit', () => {
      if (this.child === child) this.child = undefined
      for (const pending of this.pending.values()) pending.reject(new Error('Code search worker exited'))
      this.pending.clear(); resolve()
    }))
    return child
  }
  async request(request: PersistentOperation, signal: AbortSignal): Promise<PersistentResult> {
    signal.throwIfAborted()
    const child = this.start(), id = randomUUID()
    const deadline = AbortSignal.timeout(request.operation === 'prepare' || request.operation === 'build' ? 10 * 60 * 1000 : 30000)
    const scope = AbortSignal.any([signal, deadline])
    let abort: () => void = () => {}
    let killTimer: ReturnType<typeof setTimeout> | undefined
    try {
      return await new Promise<PersistentResult>((resolve, reject) => {
        this.pending.set(id, { resolve, reject })
        abort = () => {
          const writing = request.operation === 'prepare' || request.operation === 'build'
          if (!writing) this.pending.delete(id)
          if (child.connected) child.send({ type: 'cancel', id } satisfies PersistentInput, () => {})
          if (writing) killTimer = setTimeout(() => child.kill('SIGKILL'), 2000)
          else reject(new Error(signal.aborted ? 'Code search cancelled' : 'Code search timed out'))
        }
        scope.addEventListener('abort', abort, { once: true })
        if (scope.aborted) { abort(); return }
        child.send({ type: 'run', id, config: this.config, request } satisfies PersistentInput, error => {
          if (error) { this.pending.delete(id); reject(new Error('Cannot send code search request')) }
        })
      })
    } finally { scope.removeEventListener('abort', abort); clearTimeout(killTimer) }
  }
  async close(): Promise<void> {
    this.closing = true
    const child = this.child
    if (!child) return
    if (child.connected) child.send({ type: 'close' } satisfies PersistentInput, () => {})
    const timer = setTimeout(() => child.kill('SIGKILL'), 2000)
    try { await this.exit } finally { clearTimeout(timer) }
  }
}
