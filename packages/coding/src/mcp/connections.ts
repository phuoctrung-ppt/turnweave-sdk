import { MCP_MESSAGES as MSG } from '../messages/mcp.js'
import { Client, StreamableHTTPClientTransport, type ServerCapabilities, type Transport } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { resolve } from 'node:path'
import { VERSION } from '../version.js'
import { setTimeout as delay } from 'node:timers/promises'
import { McpConnectionError, connectionError, resolveMcpSecret } from './auth.js'

interface BaseServerConfig { id: string; timeoutMs?: number }
export type McpServerConfig = BaseServerConfig & (
  | { transport: 'stdio'; command: string; args?: string[]; cwd?: string; envRefs?: Record<string, string>; env?: Record<string, string> }
  | { transport: 'http'; url: string; tokenEnv?: string }
)
export interface McpConnectionEvent {
  sessionId: string
  serverId: string
  state: 'connecting' | 'connected' | 'disconnected' | 'error' | 'closed'
  error?: { code: string; message: string }
}
export interface McpConnectionStatus extends McpConnectionEvent { capabilities?: ServerCapabilities }
export interface McpConnectionOptions {
  sessionId: string
  workspace: string
  signal: AbortSignal
  env?: NodeJS.ProcessEnv
  isTrusted?: (config: McpServerConfig, context: { sessionId: string; workspace: string }) => boolean | Promise<boolean>
  onEvent?: (event: McpConnectionEvent) => void
}

interface Connection {
  config: McpServerConfig
  status: McpConnectionStatus
  abort: AbortController
  client?: Client
  transport?: Transport
  pending?: Promise<Client>
  releasing?: Promise<void>
  stopping: boolean
  reconnecting: boolean
}

const DEFAULT_TIMEOUT_MS = 10_000

/** One manager per session. Trust decisions belong to the host, never server/project metadata. */
export class McpConnectionManager {
  private readonly entries = new Map<string, Connection>()
  private closed = false
  private closing?: Promise<void>
  private readonly onAbort = () => { void this.close().catch(() => {}) }

  constructor(private readonly options: McpConnectionOptions) {
    this.closed = options.signal.aborted
    if (!this.closed) options.signal.addEventListener('abort', this.onAbort, { once: true })
  }

  async connect(config: McpServerConfig): Promise<Client> {
    if (this.closed) throw new McpConnectionError('closed', MSG.sessionClosed)
    const snapshot = validateConfig(config, this.options.workspace)
    if (this.entries.has(snapshot.id)) throw new McpConnectionError('busy', MSG.alreadyRegistered)
    const entry: Connection = {
      config: snapshot, abort: new AbortController(), stopping: false, reconnecting: false,
      status: { sessionId: this.options.sessionId, serverId: snapshot.id, state: 'connecting' },
    }
    this.entries.set(snapshot.id, entry)
    // Store pending before invoking any host callback, including trust and status observers.
    entry.pending = Promise.resolve().then(() => this.open(entry))
    return entry.pending
  }

  /** Re-establishes only the connection. Never retries/replays an application request. */
  async reconnect(id: string): Promise<Client> {
    if (this.closed) throw new McpConnectionError('closed', MSG.sessionClosed)
    const entry = this.entries.get(id)
    if (!entry) throw new McpConnectionError('config', MSG.notRegistered)
    if (entry.reconnecting || entry.status.state === 'connecting') {
      throw new McpConnectionError('busy', MSG.connecting)
    }
    entry.reconnecting = true
    await this.stop(entry)
    this.entries.delete(id)
    return this.connect(entry.config)
  }

  status(id: string): McpConnectionStatus | undefined {
    const entry = this.entries.get(id)
    return entry ? structuredClone(entry.status) : undefined
  }

  /** Idempotent, awaitable cleanup; a session AbortSignal also initiates it automatically. */
  close(): Promise<void> {
    if (this.closing) return this.closing
    this.closed = true
    this.options.signal.removeEventListener('abort', this.onAbort)
    this.closing = Promise.all([...this.entries.values()].map(entry => this.stop(entry))).then(() => {})
    return this.closing
  }

  private async open(entry: Connection): Promise<Client> {
    const timeoutMs = entry.config.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const timeout = setTimeout(() => entry.abort.abort(new McpConnectionError('timeout', MSG.timeout)), timeoutMs)
    const signal = entry.abort.signal
    try {
      signal.throwIfAborted()
      this.publish(entry, 'connecting')
      const trusted = await abortable(Promise.resolve(this.options.isTrusted?.(
        structuredClone(entry.config), { sessionId: this.options.sessionId, workspace: this.options.workspace },
      ) ?? false), signal)
      signal.throwIfAborted()
      if (!trusted) throw new McpConnectionError('untrusted', MSG.untrusted)

      const client = new Client({ name: 'keelson', version: VERSION }, { capabilities: {} })
      entry.client = client
      entry.transport = this.transport(entry)
      client.onclose = () => {
        if (!entry.stopping && entry.status.state === 'connected') this.publish(entry, 'disconnected',
          new McpConnectionError('connection', MSG.connectionClosed))
      }
      client.onerror = error => {
        if (!entry.stopping && entry.status.state === 'connected') {
          this.publish(entry, 'disconnected', connectionError(error, entry.config.transport === 'http' ? entry.config.tokenEnv : undefined))
          void this.release(entry).catch(() => {})
        }
      }
      await abortable(client.connect(entry.transport, { signal, timeout: timeoutMs, maxTotalTimeout: timeoutMs }), signal)
      signal.throwIfAborted()
      this.publish(entry, 'connected')
      entry.status.capabilities = structuredClone(client.getServerCapabilities() ?? {})
      return client
    } catch (error) {
      const safe = connectionError(signal.aborted ? signal.reason : error, entry.config.transport === 'http' ? entry.config.tokenEnv : undefined)
      await this.release(entry)
      if (!entry.stopping) this.publish(entry, 'error', safe)
      throw safe
    } finally {
      clearTimeout(timeout)
    }
  }

  private transport(entry: Connection): Transport {
    const config = entry.config
    const env = this.options.env ?? {}
    if (config.transport === 'stdio') {
      const explicitEnv: Record<string, string> = {}
      for (const [name, reference] of Object.entries(config.envRefs ?? {})) explicitEnv[name] = resolveMcpSecret(env, reference)
      for (const [name, value] of Object.entries(config.env ?? {})) explicitEnv[name] = value
      // SDK inherits a minimal environment. Never forward the host's full env or raw stderr.
      return new StdioClientTransport({ command: config.command, args: config.args, cwd: config.cwd,
        env: explicitEnv, stderr: 'ignore' })
    }
    const token = config.tokenEnv ? resolveMcpSecret(env, config.tokenEnv) : undefined
    return new StreamableHTTPClientTransport(new URL(config.url), {
      ...(token ? { authProvider: { token: async () => token } } : {}),
      requestInit: { redirect: 'error' },
      onInsufficientScope: 'throw',
      reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 },
      fetch: (input, init) => fetchMcp(input, init, config.timeoutMs ?? DEFAULT_TIMEOUT_MS, entry.abort.signal),
    })
  }

  private publish(entry: Connection, state: McpConnectionEvent['state'], error?: McpConnectionError): void {
    entry.status = { sessionId: this.options.sessionId, serverId: entry.config.id, state,
      ...(error ? { error: { code: error.code, message: error.message } } : {}) }
    // UI observers must not take down a connection or bypass its cleanup.
    try { this.options.onEvent?.(structuredClone(entry.status)) } catch { /* isolated observer */ }
  }

  private async stop(entry: Connection): Promise<void> {
    entry.stopping = true
    entry.abort.abort(new McpConnectionError('cancelled', MSG.cancelled))
    await entry.pending?.catch(() => {})
    await this.release(entry)
    if (entry.status.state !== 'closed') this.publish(entry, 'closed')
  }

  private release(entry: Connection): Promise<void> {
    if (entry.releasing) return entry.releasing
    entry.releasing = (async () => {
      const pid = entry.transport instanceof StdioClientTransport ? entry.transport.pid : null
      // Termination is best-effort and independent of local cancellation. Close the
      // protocol immediately so outstanding requests reject even if DELETE stalls.
      const termination = entry.transport instanceof StreamableHTTPClientTransport && entry.transport.sessionId
        ? entry.transport.terminateSession().catch(() => {}) : undefined
      try { await entry.client?.close() } catch { /* fall through to transport cleanup */ }
      try { await entry.transport?.close() } catch { /* no raw transport error reaches the UI */ }
      if (pid !== null) {
        try { await waitForProcessExit(pid) } catch (error) {
          this.publish(entry, 'error', connectionError(error))
          throw error
        }
      }
      await termination
    })()
    return entry.releasing
  }
}

function validateConfig(config: McpServerConfig, workspace: string): McpServerConfig {
  const invalid = () => new McpConnectionError('config', MSG.invalidConfig)
  if (!config || typeof config.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(config.id)) throw invalid()
  if (config.timeoutMs !== undefined && (!Number.isSafeInteger(config.timeoutMs) || config.timeoutMs < 1 || config.timeoutMs > 2_147_483_647)) throw invalid()
  if (config.transport === 'stdio') {
    if (typeof config.command !== 'string' || !config.command.trim() || config.command.includes('\0')) throw invalid()
    if (config.args && (!Array.isArray(config.args) || config.args.some(arg => typeof arg !== 'string' || arg.includes('\0')))) throw invalid()
    if (config.cwd !== undefined && (typeof config.cwd !== 'string' || config.cwd.includes('\0'))) throw invalid()
    if (config.envRefs !== undefined && (typeof config.envRefs !== 'object' || config.envRefs === null || Array.isArray(config.envRefs))) throw invalid()
    for (const [name, reference] of Object.entries(config.envRefs ?? {})) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || typeof reference !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(reference)) throw invalid()
    }
    if (config.env !== undefined && (typeof config.env !== 'object' || config.env === null || Array.isArray(config.env))) throw invalid()
    for (const [name, value] of Object.entries(config.env ?? {})) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || typeof value !== 'string') throw invalid()
    }
    return structuredClone({ ...config, cwd: resolve(workspace, config.cwd ?? '.') })
  }
  if (config.transport !== 'http') throw invalid()
  let url: URL
  try { url = new URL(config.url) } catch { throw invalid() }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) throw invalid()
  if (config.tokenEnv !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(config.tokenEnv)) throw invalid()
  return structuredClone(config)
}

function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
    if (signal.aborted) onAbort()
  })
}


async function fetchMcp(input: string | URL, init: RequestInit | undefined, timeoutMs: number, sessionSignal: AbortSignal): Promise<Response> {
  // DELETE may outlive local transport shutdown, but it retains its own deadline.
  const signals = init?.method === 'DELETE' ? [] : [sessionSignal, ...(init?.signal ? [init.signal] : [])]
  if (init?.method !== 'GET') {
    // Finite requests (including DELETE) remain bounded through response consumption.
    return fetch(input, { ...init, redirect: 'error', signal: AbortSignal.any([...signals, AbortSignal.timeout(timeoutMs)]) })
  }
  // A standalone SSE stream can stay healthy indefinitely. Bound its header wait,
  // then leave the body under the transport's abort signal, not a wall-clock deadline.
  const headers = new AbortController()
  const timer = setTimeout(() => headers.abort(), timeoutMs)
  try {
    return await fetch(input, { ...init, redirect: 'error', signal: AbortSignal.any([...signals, headers.signal]) })
  } finally {
    clearTimeout(timer)
  }
}


async function waitForProcessExit(pid: number): Promise<void> {
  // SDK close can return just after SIGKILL, before the OS reaps the child.
  // Do not publish closed or start a replacement until that child is gone.
  const deadline = performance.now() + 2000
  while (true) {
    try { process.kill(pid, 0) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return
      throw new McpConnectionError('connection', MSG.processExitUnconfirmed)
    }
    if (performance.now() >= deadline) {
      throw new McpConnectionError('connection', MSG.processStillRunning)
    }
    await delay(10)
  }
}
