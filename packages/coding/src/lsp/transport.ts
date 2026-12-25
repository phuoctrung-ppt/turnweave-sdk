import { spawn, type ChildProcess } from 'node:child_process'
import { Transform, Writable, type TransformCallback } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { CancellationTokenSource, createMessageConnection, StreamMessageReader, StreamMessageWriter, type MessageConnection } from 'vscode-jsonrpc/node.js'
import type { InitializeResult, ServerCapabilities } from 'vscode-languageserver-protocol'
import { filterEnv } from '../tools/process-manager.js'
import type { LspServerConfig } from './types.js'

export const MAX_MESSAGE_BYTES = 8 * 1024 * 1024
export const STARTUP_DEADLINE_MS = 5000
export const REQUEST_DEADLINE_MS = 5000
export const SHUTDOWN_KILL_GRACE_MS = 2000
export const IDLE_CLOSE_MS = 60_000

export interface LspTransportOptions {
  config: LspServerConfig
  root: string
  env?: NodeJS.ProcessEnv
  authorizeStart?: (signal: AbortSignal) => Promise<boolean>
}
export interface LspTransport {
  connection: MessageConnection
  child: ChildProcess
  root: string
  config: LspServerConfig
  capabilities: ServerCapabilities
  startedAt: number
  lastUsed: number
  request(method: string, params: unknown, signal: AbortSignal): Promise<unknown>
  notify(method: string, params: unknown): void
  close(): Promise<void>
  isAlive(): boolean
}

// Validate size before forwarding bytes to the library's framing/JSON decoder.
class FrameLimit extends Transform {
  private header = Buffer.alloc(0)
  private remaining = 0
  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
    try {
      let offset = 0
      while (offset < chunk.length) {
        if (this.remaining > 0) {
          const size = Math.min(this.remaining, chunk.length - offset)
          this.push(chunk.subarray(offset, offset + size))
          this.remaining -= size
          offset += size
        } else {
          // Headers are small; retain at most 8KiB even if no delimiter arrives.
          const byte = chunk.subarray(offset++, offset)
          this.header = Buffer.concat([this.header, byte])
          if (this.header.length > 8192) throw new Error('LSP header size limit exceeded')
          if (this.header.length < 4 || this.header.subarray(-4).toString() !== '\r\n\r\n') continue
          const matches = [...this.header.toString('ascii').matchAll(/^Content-Length:\s*(\d+)\s*$/gim)]
          const length = Number(matches[0]?.[1])
          if (matches.length !== 1 || !Number.isSafeInteger(length) || length <= 0 || length > MAX_MESSAGE_BYTES) throw new Error('LSP message size limit exceeded')
          this.remaining = length
          this.push(this.header)
          this.header = Buffer.alloc(0)
        }
      }
      done()
    } catch (error) { done(error as Error) }
  }
}

// vscode-jsonrpc 8.x rethrows a failed request write from an `async` Promise executor
// (connection.js sendRequest), so the failure escapes as an unhandled rejection that
// kills the host even though the caller handles the returned promise. Writes through
// this guard therefore never fail: a broken pipe is reported via onBroken, which marks
// the transport dead and rejects pending requests instead.
class ServerInput extends Writable {
  constructor(private readonly target: Writable, private readonly onBroken: (error: Error) => void) { super() }
  override _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void): void {
    if (this.target.destroyed || !this.target.writable) { this.onBroken(new Error('LSP server input closed')); done(); return }
    this.target.write(chunk, error => { if (error) this.onBroken(error); done() })
  }
}

export async function startTransport(options: LspTransportOptions, signal: AbortSignal): Promise<LspTransport> {
  if (signal.aborted) throw new Error('LSP cancelled')
  if (options.authorizeStart && !await options.authorizeStart(signal)) throw new Error('LSP start denied by policy')
  if (signal.aborted) throw new Error('LSP cancelled')
  const { config, root } = options
  const child = spawn(config.command, config.args, { cwd: root, env: filterEnv(options.env ?? process.env), detached: true, stdio: ['pipe', 'pipe', 'pipe'] })
  const guard = new FrameLimit()
  const reader = new StreamMessageReader(child.stdout!.pipe(guard))
  let alive = true
  let inputBroken = false
  let closing: Promise<void> | undefined
  const pending = new Set<(error: Error) => void>()
  const fail = (error: Error) => { alive = false; for (const reject of [...pending]) reject(error) }
  const breakInput = (error: Error) => { inputBroken = true; fail(error) }
  // EPIPE and similar surface here; without a listener they would crash the host.
  child.stdin!.on('error', breakInput)
  child.stdin!.once('close', () => breakInput(new Error('LSP server input closed')))
  const writer = new StreamMessageWriter(new ServerInput(child.stdin!, breakInput))
  const connection = createMessageConnection(reader, writer)
  const exited = new Promise<void>(resolve => child.once('exit', () => { fail(new Error('LSP server closed')); resolve() }))
  child.once('error', error => fail(error))
  child.stderr!.resume()
  guard.on('error', error => { fail(error); void transport.close() })
  reader.onError(error => { fail(error); void transport.close() })
  connection.onError(([error]) => fail(error))
  connection.onClose(() => fail(new Error('LSP connection closed')))

  async function request(method: string, params: unknown, requestSignal: AbortSignal, deadline: number): Promise<unknown> {
    if (requestSignal.aborted) throw new Error('LSP cancelled')
    if (!alive) throw new Error('LSP server closed')
    const cancellation = new CancellationTokenSource()
    let timer: NodeJS.Timeout | undefined
    let rejectPending: (error: Error) => void = () => {}
    const onAbort = () => { cancellation.cancel(); rejectPending(new Error('LSP cancelled')) }
    try {
      const interrupted = new Promise<never>((_, reject) => {
        rejectPending = reject
        pending.add(reject)
        requestSignal.addEventListener('abort', onAbort, { once: true })
        timer = setTimeout(() => { cancellation.cancel(); reject(new Error('LSP ' + method + ' timeout')) }, deadline)
      })
      return await Promise.race([connection.sendRequest(method, params, cancellation.token), interrupted])
    } finally {
      clearTimeout(timer)
      requestSignal.removeEventListener('abort', onAbort)
      pending.delete(rejectPending)
      cancellation.dispose()
    }
  }
  const transport: LspTransport = {
    connection, child, root, config, capabilities: {}, startedAt: Date.now(), lastUsed: Date.now(),
    request(method, params, requestSignal) { transport.lastUsed = Date.now(); return request(method, params, requestSignal, REQUEST_DEADLINE_MS) },
    notify(method, params) { try { void connection.sendNotification(method, params).catch(() => {}) } catch { /* closed */ } },
    isAlive() { return alive && !closing && child.exitCode === null && child.signalCode === null },
    close() {
      if (closing) return closing
      closing = (async () => {
        fail(new Error('LSP closed'))
        let timer: NodeJS.Timeout | undefined
        const deadline = new Promise<void>(resolve => { timer = setTimeout(() => {
          try { if (child.pid) process.kill(-child.pid, 'SIGKILL') } catch { /* exited */ }
          resolve()
        }, SHUTDOWN_KILL_GRACE_MS) })
        try {
          if (child.exitCode === null && child.signalCode === null && child.pid) {
            if (inputBroken) {
              // A server that cannot read shutdown/exit is killed instead of waiting out the grace period.
              try { process.kill(-child.pid, 'SIGKILL') } catch { /* exited */ }
            } else {
              await Promise.race([Promise.resolve().then(() => connection.sendRequest('shutdown')).catch(() => {}), exited, deadline])
              await Promise.resolve().then(() => connection.sendNotification('exit')).catch(() => {})
              await Promise.race([exited, deadline])
            }
            // SIGKILL completion precedes releasing the workspace.
            if (child.exitCode === null && child.signalCode === null) await exited
          }
        } finally {
          clearTimeout(timer)
          // The leader can exit before its language-service subprocesses.
          try { if (child.pid) process.kill(-child.pid, 'SIGKILL') } catch { /* group exited */ }
          connection.dispose()
          child.stdin?.destroy(); child.stdout?.destroy(); child.stderr?.destroy(); guard.destroy()
        }
      })()
      return closing
    },
  }
  connection.listen()
  try {
    const result = await request('initialize', {
      processId: process.pid, rootUri: pathToFileURL(root).href,
      capabilities: { general: { positionEncodings: ['utf-16'] }, textDocument: {
        synchronization: { dynamicRegistration: false, didSave: false, willSave: false, willSaveWaitUntil: false },
        publishDiagnostics: { versionSupport: true }, diagnostic: { dynamicRegistration: false },
        definition: { linkSupport: true }, references: {}, hover: { contentFormat: ['markdown', 'plaintext'] },
      }, workspace: { workspaceFolders: true } },
      workspaceFolders: [{ uri: pathToFileURL(root).href, name: 'workspace' }],
    }, signal, STARTUP_DEADLINE_MS) as InitializeResult
    transport.capabilities = result.capabilities
    if (result.capabilities.positionEncoding && result.capabilities.positionEncoding !== 'utf-16') throw new Error('Unsupported LSP position encoding: ' + result.capabilities.positionEncoding)
    await connection.sendNotification('initialized', {})
    return transport
  } catch (error) { await transport.close(); throw error }
}
