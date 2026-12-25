import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import type { ReadableStream } from 'node:stream/web'
import { randomUUID } from 'node:crypto'
import { Server, WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/server'
import { McpConnectionManager, type McpConnectionEvent, type McpServerConfig } from './connections.js'

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup()
  cleanups.length = 0
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

function local(mode = 'normal', id = 'local'): { config: McpServerConfig; marker: string } {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-test-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const marker = join(dir, 'started.json')
  return { marker, config: { id, transport: 'stdio', command: process.execPath,
    args: [resolve('tests/fixtures/mcp/stdio-server.mjs'), marker, mode] } }
}
function manager(options: Partial<ConstructorParameters<typeof McpConnectionManager>[0]> = {}) {
  const controller = new AbortController()
  const events: McpConnectionEvent[] = []
  const instance = new McpConnectionManager({ sessionId: 'test', workspace: process.cwd(), signal: controller.signal,
    isTrusted: () => true, onEvent: event => events.push(event), ...options })
  cleanups.push(() => instance.close())
  return { instance, controller, events }
}
function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch { return false }
}
async function httpFixture(options: { status?: number; token?: string; hang?: boolean; redirect?: string; sse?: boolean; toolDelay?: number; stallDelete?: boolean } = {}) {
  const calls: { method: string; auth?: string; rpcMethod?: string }[] = []
  const sdk = new Server({ name: 'http-fixture', version: '1.0' }, { capabilities: { tools: {} } })
  sdk.setRequestHandler('tools/list', () => ({ tools: options.toolDelay ? [{ name: 'slow', inputSchema: { type: 'object' } }] : [] }))
  sdk.setRequestHandler('tools/call', async () => {
    await new Promise(resolve => setTimeout(resolve, options.toolDelay ?? 0))
    return { content: [{ type: 'text', text: 'done' }] }
  })
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: randomUUID, enableJsonResponse: true })
  await sdk.connect(transport)
  const server = createServer(async (req, res) => {
    const call = { method: req.method!, auth: req.headers.authorization, rpcMethod: undefined as string | undefined }
    calls.push(call)
    if (options.stallDelete && req.method === 'DELETE') return
    if (options.hang) return
    if (options.redirect) { res.writeHead(307, { location: options.redirect }); res.end(); return }
    if (options.status || (options.token && req.headers.authorization !== `Bearer ${options.token}`)) {
      res.writeHead(options.status ?? 401); res.end(`denied ${req.headers.authorization ?? ''}`); return
    }
    // No standalone SSE stream; per-request JSON is a valid Streamable HTTP mode.
    if (req.method === 'GET' && !options.sse) { res.writeHead(405); res.end(); return }
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    if (req.method === 'POST') call.rpcMethod = JSON.parse(Buffer.concat(chunks).toString()).method
    const request = new Request(`http://127.0.0.1${req.url}`, { method: req.method,
      headers: req.headers as Record<string, string>,
      ...(req.method === 'POST' ? { body: Buffer.concat(chunks).toString() } : {}) })
    try {
      const response = await transport.handleRequest(request)
      res.writeHead(response.status, Object.fromEntries(response.headers))
      if (req.method === 'GET' && response.body) {
        res.flushHeaders()
        const stream = Readable.fromWeb(response.body as ReadableStream)
        stream.on('error', () => res.destroy())
        res.on('close', () => stream.destroy())
        stream.pipe(res)
      } else {
        res.end(Buffer.from(await response.arrayBuffer()))
      }
    } catch { res.writeHead(500); res.end() }
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address() as { port: number }
  cleanups.push(async () => { await sdk.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) })
  return { url: `http://127.0.0.1:${addr.port}/mcp`, calls }
}

describe('MCP connection manager', () => {
  it('does not spawn an untrusted local server, and never trusts by default', async () => {
    const { config, marker } = local()
    const { instance } = manager({ isTrusted: undefined })
    await expect(instance.connect(config)).rejects.toMatchObject({ code: 'untrusted' })
    expect(existsSync(marker)).toBe(false)
  })

  it('negotiates capabilities with a real stdio server and closes its process', async () => {
    const { config, marker } = local()
    const { instance, events } = manager()
    const client = await instance.connect(config)
    expect((await client.listTools()).tools[0].name).toBe('record')
    expect(instance.status('local')).toMatchObject({ state: 'connected', capabilities: { tools: {}, resources: {} } })
    const { pid } = JSON.parse(readFileSync(marker, 'utf8'))
    await instance.close()
    await vi.waitFor(() => expect(alive(pid)).toBe(false))
    expect(events.map(event => event.state)).toEqual(['connecting', 'connected', 'closed'])
    await expect(instance.connect(config)).rejects.toMatchObject({ code: 'closed' })
  })

  it('only forwards explicitly referenced credentials and never writes server stderr to the terminal', async () => {
    vi.stubEnv('PROVIDER_API_KEY', 'provider-secret-do-not-inherit')
    const { config, marker } = local()
    const writes = vi.spyOn(process.stderr, 'write')
    const { instance, events } = manager({ env: { SERVER_TOKEN: 'private-mcp-token' } })
    await instance.connect({ ...config, transport: 'stdio', envRefs: { MCP_TEST_TOKEN: 'SERVER_TOKEN' } } as McpServerConfig)
    expect(JSON.parse(readFileSync(marker, 'utf8'))).toMatchObject({ token: 'private-mcp-token' })
    expect(JSON.parse(readFileSync(marker, 'utf8')).leaked).toBeUndefined()
    expect(JSON.stringify(events)).not.toContain('private-mcp-token')
    expect(writes.mock.calls.map(call => String(call[0])).join('')).not.toContain('private-mcp-token')
  })

  it('reports a dropped connection without killing the session or reconnecting automatically', async () => {
    const first = local('normal', 'first')
    const second = local('normal', 'second')
    const { instance, controller } = manager()
    await instance.connect(first.config)
    const secondClient = await instance.connect(second.config)
    process.kill(JSON.parse(readFileSync(first.marker, 'utf8')).pid, 'SIGKILL')
    await vi.waitFor(() => expect(instance.status('first')?.state).toBe('disconnected'))
    expect(controller.signal.aborted).toBe(false)
    await expect(secondClient.ping()).resolves.toEqual({})
  })

  it('reconnects explicitly, rechecks trust and does not replay completed tools', async () => {
    const { config, marker } = local()
    let trusted = true
    const { instance } = manager({ isTrusted: () => trusted })
    const client = await instance.connect(config)
    await client.callTool({ name: 'record', arguments: {} })
    const oldPid = JSON.parse(readFileSync(marker, 'utf8')).pid
    const next = await instance.reconnect('local')
    expect(next).not.toBe(client)
    expect(JSON.parse(readFileSync(marker, 'utf8')).pid).not.toBe(oldPid)
    expect(alive(oldPid)).toBe(false)
    expect(readFileSync(`${marker}.calls`, 'utf8')).toBe('called\n')
    trusted = false
    await expect(instance.reconnect('local')).rejects.toMatchObject({ code: 'untrusted' })
  })

  it('cancels only processes belonging to the aborted session', async () => {
    const first = local('normal', 'one')
    const second = local('normal', 'two')
    const a = manager()
    const b = manager()
    await a.instance.connect(first.config)
    const other = await b.instance.connect(second.config)
    const pid = JSON.parse(readFileSync(first.marker, 'utf8')).pid
    a.controller.abort()
    await a.instance.close()
    expect(alive(pid)).toBe(false)
    await expect(other.ping()).resolves.toEqual({})
  })

  it('times out an unresponsive initialize and cleans up the child', async () => {
    const { config, marker } = local('hang')
    const { instance } = manager()
    await expect(instance.connect({ ...config, timeoutMs: 500 })).rejects.toMatchObject({ code: 'timeout' })
    const pid = JSON.parse(readFileSync(marker, 'utf8')).pid
    await vi.waitFor(() => expect(alive(pid)).toBe(false))
    expect(instance.status('local')?.state).toBe('error')
  })

  it('cancels a pending initialization and refuses an already aborted session', async () => {
    const { config, marker } = local('hang')
    const { instance, controller } = manager()
    const pending = expect(instance.connect(config)).rejects.toMatchObject({ code: 'cancelled' })
    await vi.waitFor(() => expect(existsSync(marker)).toBe(true))
    controller.abort()
    await pending
    await instance.close()
    expect(alive(JSON.parse(readFileSync(marker, 'utf8')).pid)).toBe(false)
    await expect(instance.connect(config)).rejects.toMatchObject({ code: 'closed' })
  })

  it('does not spawn after async trust resolves following cancellation', async () => {
    const { config, marker } = local()
    let approve!: (value: boolean) => void
    const { instance, controller } = manager({ isTrusted: () => new Promise(resolve => { approve = resolve }) })
    const result = expect(instance.connect(config)).rejects.toMatchObject({ code: 'cancelled' })
    await vi.waitFor(() => expect(approve).toBeTypeOf('function'))
    controller.abort()
    approve(true)
    await result
    expect(existsSync(marker)).toBe(false)
  })

  it('rejects duplicate connections rather than orphaning an existing process', async () => {
    const { config, marker } = local()
    const { instance } = manager()
    const client = await instance.connect(config)
    const pid = JSON.parse(readFileSync(marker, 'utf8')).pid
    await expect(instance.connect(config)).rejects.toMatchObject({ code: 'busy' })
    expect(JSON.parse(readFileSync(marker, 'utf8')).pid).toBe(pid)
    await expect(client.ping()).resolves.toEqual({})
  })

  it('connects with Streamable HTTP bearer auth and terminates the remote session on close', async () => {
    const { url, calls } = await httpFixture({ token: 'http-secret' })
    const { instance } = manager({ env: { MCP_TOKEN: 'http-secret' } })
    const client = await instance.connect({ id: 'remote', transport: 'http', url, tokenEnv: 'MCP_TOKEN' })
    expect((await client.listTools()).tools).toEqual([])
    expect(instance.status('remote')).toMatchObject({ state: 'connected', capabilities: { tools: {} } })
    await instance.close()
    expect(calls.some(call => call.method === 'DELETE')).toBe(true)
    expect(calls.every(call => call.auth === 'Bearer http-secret')).toBe(true)
  })

  it.each([401, 403])('returns actionable, credential-free errors for HTTP %i', async status => {
    const { url, calls } = await httpFixture({ status })
    const { instance, events } = manager({ env: { MCP_TOKEN: 'never-log-this-token' } })
    const error = await instance.connect({ id: 'remote', transport: 'http', url, tokenEnv: 'MCP_TOKEN' }).catch(error => error)
    expect(error).toMatchObject({ code: 'auth' })
    expect(error.message).toMatch(/MCP_TOKEN/)
    expect(error.message).toMatch(/quyền|credential|token/i)
    expect(String(error)).not.toContain('never-log-this-token')
    expect(JSON.stringify(events)).not.toContain('never-log-this-token')
    expect(calls.filter(call => call.method === 'POST')).toHaveLength(1)
  })

  it('fails missing credentials before making a request', async () => {
    const { url, calls } = await httpFixture()
    const { instance } = manager({ env: {} })
    await expect(instance.connect({ id: 'remote', transport: 'http', url, tokenEnv: 'MISSING_TOKEN' }))
      .rejects.toMatchObject({ code: 'auth' })
    expect(calls).toEqual([])
  })

  it('does not use ambient credentials when no explicit credential source is supplied', async () => {
    vi.stubEnv('AMBIENT_MCP_TOKEN', 'must-not-be-sent')
    const { url, calls } = await httpFixture({ token: 'must-not-be-sent' })
    const { instance } = manager()
    await expect(instance.connect({ id: 'ambient', transport: 'http', url, tokenEnv: 'AMBIENT_MCP_TOKEN' }))
      .rejects.toMatchObject({ code: 'auth' })
    expect(calls).toEqual([])
  })

  it('does not contact an untrusted remote endpoint or follow redirects', async () => {
    const target = await httpFixture()
    const source = await httpFixture({ redirect: target.url })
    const { instance } = manager({ isTrusted: () => false })
    await expect(instance.connect({ id: 'untrusted', transport: 'http', url: target.url })).rejects.toMatchObject({ code: 'untrusted' })
    const trusted = manager().instance
    await expect(trusted.connect({ id: 'redirect', transport: 'http', url: source.url })).rejects.toMatchObject({ code: 'connection' })
    expect(target.calls).toEqual([])
  })

  it('bounds a stalled HTTP handshake and leaves other connections usable', async () => {
    const stalled = await httpFixture({ hang: true })
    const { instance, controller } = manager()
    await expect(instance.connect({ id: 'stalled', transport: 'http', url: stalled.url, timeoutMs: 100 }))
      .rejects.toMatchObject({ code: 'timeout' })
    expect(controller.signal.aborted).toBe(false)
    const client = await instance.connect(local().config)
    await expect(client.ping()).resolves.toEqual({})
  })

  it.each([undefined, null, 42])('rejects a malformed server id (%s) before asking for trust', async id => {
    const { config } = local()
    const trust = vi.fn(() => true)
    const { instance } = manager({ isTrusted: trust })
    await expect(instance.connect({ ...config, id } as unknown as McpServerConfig)).rejects.toMatchObject({ code: 'config' })
    expect(trust).not.toHaveBeenCalled()
  })

  it('uses the approved config snapshot even when the caller or trust callback mutates its copy', async () => {
    const { config, marker } = local()
    if (config.transport !== 'stdio') throw new Error('fixture')
    let approve!: (value: boolean) => void
    const { instance } = manager({ isTrusted: approved => {
      if (approved.transport === 'stdio') approved.args = ['-e', 'process.exit(1)']
      return new Promise(resolve => { approve = resolve })
    } })
    const pending = instance.connect(config)
    await vi.waitFor(() => expect(approve).toBeTypeOf('function'))
    config.args!.splice(0, config.args!.length, '-e', 'process.exit(1)')
    approve(true)
    await expect(pending).resolves.toBeDefined()
    expect(existsSync(marker)).toBe(true)
  })

  it('bounds trust checks that never resolve and closes without waiting for them', async () => {
    const { config, marker } = local()
    const { instance } = manager({ isTrusted: () => new Promise(() => {}) })
    await expect(instance.connect({ ...config, timeoutMs: 30 })).rejects.toMatchObject({ code: 'timeout' })
    await instance.close()
    expect(existsSync(marker)).toBe(false)
  })

  it('contains observer failures and strips untrusted error content', async () => {
    const { config } = local()
    const { instance } = manager({ onEvent: () => { throw new Error('UI failed') } })
    const client = await instance.connect(config)
    await expect(client.ping()).resolves.toEqual({})
    const failed = manager({ isTrusted: () => { throw new Error('credential: secret-value') } })
    const error = await failed.instance.connect({ ...config, id: 'broken' }).catch(error => error)
    expect(error).toMatchObject({ code: 'connection' })
    expect(String(error)).not.toContain('secret-value')
    expect(JSON.stringify(failed.events)).not.toContain('secret-value')
  })


  it('keeps a healthy standalone SSE stream open beyond the connection timeout', async () => {
    const { url, calls } = await httpFixture({ sse: true })
    const { instance, controller } = manager()
    const client = await instance.connect({ id: 'streaming', transport: 'http', url, timeoutMs: 500 })
    await vi.waitFor(() => expect(calls.some(call => call.method === 'GET')).toBe(true))
    await new Promise(resolve => setTimeout(resolve, 750))
    expect(instance.status('streaming')?.state).toBe('connected')
    await expect(client.ping()).resolves.toEqual({})
    controller.abort()
    await instance.close()
    expect(instance.status('streaming')?.state).toBe('closed')
    expect(calls.some(call => call.method === 'DELETE')).toBe(true)
  })


  it('does not report cleanup complete before a stubborn stdio process has exited', async () => {
    const { config, marker } = local('stubborn')
    const { instance } = manager()
    await instance.connect(config)
    const { pid } = JSON.parse(readFileSync(marker, 'utf8'))
    cleanups.push(() => { if (alive(pid)) process.kill(pid, 'SIGKILL') })
    await instance.close()
    expect(alive(pid)).toBe(false)
    expect(instance.status('local')?.state).toBe('closed')
  }, 10_000)


  it('cancels active HTTP requests immediately even when remote session termination stalls', async () => {
    const { url, calls } = await httpFixture({ toolDelay: 200, stallDelete: true })
    const { instance, controller } = manager()
    const client = await instance.connect({ id: 'remote', transport: 'http', url, timeoutMs: 1000 })
    const result = client.callTool({ name: 'slow', arguments: {} }).then(() => 'resolved', () => 'rejected')
    await vi.waitFor(() => expect(calls.some(call => call.rpcMethod === 'tools/call')).toBe(true))
    controller.abort()
    await vi.waitFor(() => expect(calls.some(call => call.method === 'DELETE')).toBe(true))
    expect(await result).toBe('rejected')
    await expect(client.ping()).rejects.toBeDefined()
    await instance.close()
    expect(instance.status('remote')?.state).toBe('closed')
  })

})
